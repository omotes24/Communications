"use client";

import { useCallback, useRef, useState } from "react";

import {
  normalizeCommonTranscriptErrors,
  normalizeTranscriptForSubmit,
} from "@/components/audio/transcript-auto-submit";
import { startLevelMeter, type LevelMeter } from "@/lib/audio/level-meter";
import {
  endsWithSentenceMark,
  looksUnfinishedText,
  UtteranceCommitter,
  VoiceActivityDetector,
} from "@/lib/glasses/voice-activity";
import type { RealtimeTranscriptionDelay } from "@/lib/openai/transcription-delay";

export type TranscriptItem = {
  id: string;
  source: "local" | "remote";
  text: string;
  final: boolean;
  createdAt: number;
};

type RealtimeEvent = {
  type?: string;
  item_id?: string;
  delta?: string;
  transcript?: string;
};

type RealtimeSessionResponse = {
  value?: string;
  provider?: "openai" | "groq";
  model?: string;
  reservationExpiresAt?: string;
  reservationSeconds?: number;
};

type RealtimeTranscriptionOptions = {
  transcriptionDelay?: RealtimeTranscriptionDelay;
  /**
   * 音声の確定（input_audio_buffer.commit）の出し方。
   * interval（既定）は一定間隔で確定する。utterance は音量から話の切れ目を見つけて、
   * そこで確定する。単語の途中で区切られないぶん、認識の精度が上がる。音量を測れない
   * 環境では interval と同じ動きになる。manual は自動では確定せず、呼び出し側が
   * 話の切れ目で commit() を呼ぶ。
   */
  commitMode?: "interval" | "manual" | "utterance";
  /**
   * 雑音抑制の指定。省くとサーバーの設定（既定は far_field）を使う。
   * 1 本の音声に近くの大きな声と遠くの小さな声が混ざるときは "off" にする
   * （far_field は、大きな声のあとの小さな声を消してしまう）。
   */
  noiseReduction?: "off" | "near_field" | "far_field";
};

const groqSegmentMs = 2800;
const realtimeCommitIntervalMs = 1800;
/**
 * 音量の通知がこの時間届かなければ、計測が止まったとみなす（音声の処理をブラウザに
 * 止められたなど）。届くようになるまで、一定間隔の確定で補う。
 */
const levelStallMs = 3000;
const realtimeRenewalLeadMs = 15_000;

function getSupportedAudioMimeType(): string | undefined {
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
  ];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type));
}

function recordAudioSegment(
  stream: MediaStream,
  durationMs: number,
  onRecorder: (recorder: MediaRecorder) => void,
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    if (typeof MediaRecorder === "undefined") {
      reject(new Error("このブラウザは音声録音に対応していません"));
      return;
    }

    const mimeType = getSupportedAudioMimeType();
    const chunks: Blob[] = [];
    const recorder = new MediaRecorder(
      stream,
      mimeType ? { mimeType } : undefined,
    );
    onRecorder(recorder);

    recorder.addEventListener("dataavailable", (event) => {
      if (event.data.size > 0) {
        chunks.push(event.data);
      }
    });
    recorder.addEventListener("error", () => {
      reject(new Error("音声録音に失敗しました"));
    });
    recorder.addEventListener("stop", () => {
      resolve(
        new Blob(chunks, {
          type: recorder.mimeType || mimeType || "audio/webm",
        }),
      );
    });

    recorder.start();
    window.setTimeout(() => {
      if (recorder.state !== "inactive") {
        recorder.stop();
      }
    }, durationMs);
  });
}

export function useRealtimeTranscription() {
  const [status, setStatus] = useState<
    "idle" | "connecting" | "live" | "error"
  >("idle");
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<TranscriptItem[]>([]);
  const peerRef = useRef<RTCPeerConnection | null>(null);
  const channelRef = useRef<RTCDataChannel | null>(null);
  const realtimeCommitIntervalRef = useRef<number | null>(null);
  const levelMeterRef = useRef<LevelMeter | null>(null);
  /** いま話している区切り（まだ確定していない発話）の、文字起こしの途中経過。 */
  const partialRef = useRef<{ itemId: string; text: string } | null>(null);
  /** 音量から見た声の様子。音量を測っていないときは null。 */
  const voiceRef = useRef<{ lastLevelAt: number; lastSpeechAt: number } | null>(
    null,
  );
  const realtimeRenewalTimerRef = useRef<number | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunkSessionRef = useRef<{
    stopped: boolean;
    stream: MediaStream;
  } | null>(null);

  const stop = useCallback((options: { stopTracks?: boolean } = {}) => {
    const stopTracks = options.stopTracks ?? true;
    if (realtimeRenewalTimerRef.current) {
      window.clearTimeout(realtimeRenewalTimerRef.current);
      realtimeRenewalTimerRef.current = null;
    }
    if (realtimeCommitIntervalRef.current) {
      window.clearInterval(realtimeCommitIntervalRef.current);
      realtimeCommitIntervalRef.current = null;
    }
    levelMeterRef.current?.stop();
    levelMeterRef.current = null;
    partialRef.current = null;
    voiceRef.current = null;
    if (chunkSessionRef.current) {
      chunkSessionRef.current.stopped = true;
      if (stopTracks) {
        chunkSessionRef.current.stream
          .getTracks()
          .forEach((track) => track.stop());
      }
    }
    if (
      mediaRecorderRef.current &&
      mediaRecorderRef.current.state !== "inactive"
    ) {
      mediaRecorderRef.current.stop();
    }
    channelRef.current?.close();
    if (stopTracks) {
      peerRef.current?.getSenders().forEach((sender) => sender.track?.stop());
    }
    peerRef.current?.close();
    channelRef.current = null;
    peerRef.current = null;
    mediaRecorderRef.current = null;
    chunkSessionRef.current = null;
    setStatus("idle");
  }, []);

  async function requestRealtimeSession(
    options: RealtimeTranscriptionOptions = {},
  ): Promise<RealtimeSessionResponse> {
    const tokenResponse = await fetch("/api/realtime-session", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-operation-id": crypto.randomUUID(),
        "x-request-id": crypto.randomUUID(),
      },
      body: JSON.stringify({
        transcriptionDelay: options.transcriptionDelay,
        noiseReduction: options.noiseReduction,
      }),
    });
    if (!tokenResponse.ok) {
      throw new Error("Realtime セッションを作成できませんでした");
    }
    return (await tokenResponse.json()) as RealtimeSessionResponse;
  }

  function scheduleRealtimeReservationRenewal(
    stream: MediaStream,
    reservationSeconds: number | undefined,
    options: RealtimeTranscriptionOptions,
  ) {
    if (realtimeRenewalTimerRef.current) {
      window.clearTimeout(realtimeRenewalTimerRef.current);
      realtimeRenewalTimerRef.current = null;
    }
    const reservationMs = Math.max(
      1000,
      Math.floor((reservationSeconds ?? 180) * 1000),
    );
    const renewalLeadMs = Math.min(
      realtimeRenewalLeadMs,
      Math.max(1000, Math.floor(reservationMs / 3)),
    );
    const renewalDelayMs = Math.max(1000, reservationMs - renewalLeadMs);

    realtimeRenewalTimerRef.current = window.setTimeout(() => {
      if (
        stream.getAudioTracks().every((track) => track.readyState === "ended")
      ) {
        return;
      }
      void requestRealtimeSession(options)
        .then((nextSession) => {
          setError(null);
          scheduleRealtimeReservationRenewal(
            stream,
            nextSession.reservationSeconds,
            options,
          );
        })
        .catch((caught) => {
          setError(
            caught instanceof Error
              ? caught.message
              : "Realtime予約の更新に失敗しました。録音は継続中です。自動で再試行します。",
          );
          realtimeRenewalTimerRef.current = window.setTimeout(() => {
            scheduleRealtimeReservationRenewal(stream, 30, options);
          }, 10_000);
        });
    }, renewalDelayMs);
  }

  const startChunkedTranscription = useCallback(
    async (stream: MediaStream, source: "local" | "remote") => {
      const session = { stopped: false, stream };
      chunkSessionRef.current = session;
      setStatus("live");

      while (!session.stopped) {
        const blob = await recordAudioSegment(
          stream,
          groqSegmentMs,
          (recorder) => {
            mediaRecorderRef.current = recorder;
          },
        );
        if (session.stopped || blob.size === 0) {
          continue;
        }

        const id = crypto.randomUUID();
        setItems((current) => [
          {
            id,
            source,
            text: "...",
            final: false,
            createdAt: Date.now(),
          },
          ...current,
        ]);

        try {
          const formData = new FormData();
          formData.append("audio", blob, `audio-${Date.now()}.webm`);
          const response = await fetch("/api/transcribe-audio", {
            method: "POST",
            headers: {
              "x-operation-id": crypto.randomUUID(),
              "x-request-id": crypto.randomUUID(),
            },
            body: formData,
          });
          if (!response.ok) {
            throw new Error("音声文字起こしに失敗しました");
          }
          const data = (await response.json()) as { text?: string };
          const text = normalizeTranscriptForSubmit(data.text ?? "");
          setItems((current) => {
            if (!text) {
              return current.filter((item) => item.id !== id);
            }
            return current.map((item) =>
              item.id === id ? { ...item, text, final: true } : item,
            );
          });
        } catch (caught) {
          setItems((current) => current.filter((item) => item.id !== id));
          setError(
            caught instanceof Error ? caught.message : "音声文字起こしエラー",
          );
        }
      }
    },
    [],
  );

  async function start(
    stream: MediaStream,
    source: "local" | "remote",
    options: RealtimeTranscriptionOptions = {},
  ) {
    stop();
    setStatus("connecting");
    setError(null);

    try {
      const tokenData = await requestRealtimeSession(options);
      scheduleRealtimeReservationRenewal(
        stream,
        tokenData.reservationSeconds,
        options,
      );
      if (tokenData.provider === "groq") {
        void startChunkedTranscription(stream, source).catch((caught) => {
          setError(
            caught instanceof Error ? caught.message : "音声文字起こしエラー",
          );
          setStatus("error");
        });
        return;
      }

      const token = tokenData.value;
      if (!token || token.startsWith("mock-")) {
        setItems((current) => [
          {
            id: crypto.randomUUID(),
            source,
            text: "モックモードでは実音声の文字起こしは行いません。手動入力を使用してください。",
            final: true,
            createdAt: Date.now(),
          },
          ...current,
        ]);
        setStatus("live");
        return;
      }

      // 話の切れ目で確定している間は、声のない間も決まった間隔で区切って流す。その区切りは
      // 文字が空で返るので、一覧には足さない。
      let dropSilentItems = false;
      // 確定を送った区切り。遅れて届くその区切りの途中経過は、次の発話のものとして扱わない。
      let committedItemId: string | null = null;
      const peer = new RTCPeerConnection();
      peerRef.current = peer;
      stream.getAudioTracks().forEach((track) => peer.addTrack(track, stream));
      const channel = peer.createDataChannel("oai-events");
      channelRef.current = channel;

      const sendCommit = () => {
        if (channel.readyState !== "open") {
          return;
        }
        channel.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
      };
      /** 一定間隔の確定。shouldCommit が false を返す間は送らない。 */
      const startIntervalCommits = (shouldCommit: () => boolean) => {
        realtimeCommitIntervalRef.current = window.setInterval(() => {
          if (shouldCommit()) {
            sendCommit();
          }
        }, realtimeCommitIntervalMs);
      };
      /**
       * 話の切れ目で確定する。音量を測れなければ、一定間隔の確定にする。計測が途中で
       * 止まったときも、届くようになるまで一定間隔の確定で補う。
       */
      const startUtteranceCommits = async () => {
        const detector = new VoiceActivityDetector();
        // 文字起こしの途中経過が言いかけで終わっているあいだは、言い終わりの区切りを少し待つ。
        const committer = new UtteranceCommitter(performance.now(), {
          holdEnd: () => looksUnfinishedText(partialRef.current?.text ?? ""),
          endEarly: () => endsWithSentenceMark(partialRef.current?.text ?? ""),
        });
        const startedAt = performance.now();
        const voice = { lastLevelAt: startedAt, lastSpeechAt: startedAt };
        const meter = await startLevelMeter(stream, (rms, seconds) => {
          const now = performance.now();
          voice.lastLevelAt = now;
          const speech = detector.update(rms, seconds);
          if (speech) {
            voice.lastSpeechAt = now;
          }
          committer.onAudio(speech, now, now);
          if (committer.poll(now)) {
            committedItemId = partialRef.current?.itemId ?? committedItemId;
            partialRef.current = null;
            sendCommit();
          }
        });
        if (peerRef.current !== peer || channel.readyState !== "open") {
          // 計測の準備をしている間に、止められた。
          meter?.stop();
          return;
        }
        levelMeterRef.current = meter;
        voiceRef.current = meter ? voice : null;
        dropSilentItems = meter !== null;
        startIntervalCommits(
          () => !meter || performance.now() - voice.lastLevelAt > levelStallMs,
        );
      };

      channel.addEventListener("open", () => {
        if (options.commitMode === "manual") {
          return;
        }
        if (options.commitMode === "utterance") {
          void startUtteranceCommits();
          return;
        }
        startIntervalCommits(() => true);
      });

      channel.addEventListener("close", () => {
        if (realtimeCommitIntervalRef.current) {
          window.clearInterval(realtimeCommitIntervalRef.current);
          realtimeCommitIntervalRef.current = null;
        }
        if (peerRef.current === peer) {
          levelMeterRef.current?.stop();
          levelMeterRef.current = null;
          voiceRef.current = null;
        }
      });

      channel.addEventListener("message", (event) => {
        const data = JSON.parse(event.data as string) as RealtimeEvent;
        if (data.type === "conversation.item.input_audio_transcription.delta") {
          const partialItemId = data.item_id ?? "pending";
          if (partialItemId !== committedItemId) {
            partialRef.current = {
              itemId: partialItemId,
              text: `${
                partialRef.current?.itemId === partialItemId
                  ? partialRef.current.text
                  : ""
              }${data.delta ?? ""}`,
            };
          }
          setItems((current) => {
            const id = data.item_id ?? "pending";
            const delta = normalizeCommonTranscriptErrors(data.delta ?? "");
            const existing = current.find((item) => item.id === id);
            if (!existing) {
              return [
                {
                  id,
                  source,
                  text: delta,
                  final: false,
                  createdAt: Date.now(),
                },
                ...current,
              ];
            }
            return current.map((item) =>
              item.id === id
                ? {
                    ...item,
                    text: normalizeCommonTranscriptErrors(
                      `${item.text}${data.delta ?? ""}`,
                    ),
                  }
                : item,
            );
          });
        }
        if (
          data.type === "conversation.item.input_audio_transcription.completed"
        ) {
          if (partialRef.current?.itemId === data.item_id) {
            partialRef.current = null;
          }
          setItems((current) => {
            const id = data.item_id ?? crypto.randomUUID();
            const transcript = normalizeTranscriptForSubmit(
              data.transcript ?? "",
            );
            const existing = current.some((item) => item.id === id);
            if (!transcript && !existing && dropSilentItems) {
              // 声のない区切り。何も足さない。
              return current;
            }
            if (!existing) {
              return [
                {
                  id,
                  source,
                  text: transcript,
                  final: true,
                  createdAt: Date.now(),
                },
                ...current,
              ];
            }
            return current.map((item) =>
              item.id === id
                ? {
                    ...item,
                    text: transcript || item.text,
                    final: true,
                  }
                : item,
            );
          });
        }
      });

      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      const sdpResponse = await fetch(
        "https://api.openai.com/v1/realtime/calls",
        {
          method: "POST",
          body: offer.sdp,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/sdp",
          },
        },
      );
      if (!sdpResponse.ok) {
        throw new Error("Realtime WebRTC 接続に失敗しました");
      }
      await peer.setRemoteDescription({
        type: "answer",
        sdp: await sdpResponse.text(),
      });
      setStatus("live");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "音声接続エラー");
      setStatus("error");
    }
  }

  /** いままでに送った音声を 1 つの区切りとして確定する。送れたら true。 */
  const commit = useCallback((): boolean => {
    const channel = channelRef.current;
    if (!channel || channel.readyState !== "open") {
      return false;
    }
    channel.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
    return true;
  }, []);

  /**
   * 声が止んでからの時間（ミリ秒）。音量を測っていないとき（一定間隔の確定で動いている
   * とき）や、計測が止まっているときは null。
   */
  const quietMs = useCallback((): number | null => {
    const voice = voiceRef.current;
    if (!voice) {
      return null;
    }
    const now = performance.now();
    return now - voice.lastLevelAt > levelStallMs
      ? null
      : now - voice.lastSpeechAt;
  }, []);

  return { status, error, items, start, stop, setItems, commit, quietMs };
}
