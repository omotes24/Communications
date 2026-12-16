"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  normalizeCommonTranscriptErrors,
  normalizeTranscriptForSubmit,
} from "@/components/audio/transcript-auto-submit";
import type { TranscriptItem } from "@/components/audio/use-realtime-transcription";
import {
  RealtimeTranscriptionSocket,
  type RealtimeSessionGrant,
  type RealtimeSocketStatus,
} from "@/lib/glasses/realtime-socket";
import type { CommitReason } from "@/lib/glasses/voice-activity";
import type { RealtimeTranscriptionDelay } from "@/lib/openai/transcription-delay";

/** 確定した 1 区切り（発話）について、グラス側で分かっていること。 */
export type UtteranceMeta = {
  reason: CommitReason;
  /** 声が入っていた長さ（秒）。 */
  speechSeconds: number;
  /**
   * 声の入ったフレームのうち、グラスが「自分の声」と判定した割合（0..1）。
   * 判定が届かないとき（スマホのマイクなど）は null。診断用。
   */
  selfShare: number | null;
  /**
   * 声の入ったフレームのうち、グラスをかけている人が話していた割合（0..1）。
   * グラスの判定と声の大きさの両方で見分けたもの。判定が届かないときは null。
   */
  ownShare: number | null;
  /** 声の入ったフレームの音量の平均（0..1 の RMS）。診断用。 */
  level: number;
  /** 確定の通し番号。区切りの音声を、文字起こしのやり直しのために取っておくときの鍵。 */
  seq?: number;
  /** 文字起こしをやり直した結果に置き換えたもの。 */
  retried?: boolean;
};

export type GlassesTranscriptItem = TranscriptItem & {
  meta: UtteranceMeta | null;
};

/** 画面に持っておく文字起こしの数。長い面接でも処理が重くならないようにする。 */
const maxItems = 300;

async function requestRealtimeSession(
  transcriptionDelay: RealtimeTranscriptionDelay | undefined,
): Promise<RealtimeSessionGrant> {
  const response = await fetch("/api/realtime-session", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-operation-id": crypto.randomUUID(),
      "x-request-id": crypto.randomUUID(),
    },
    // 雑音抑制は切る。far_field は、本人の大きな声のあと、相手の小さな声を消してしまう。
    body: JSON.stringify({ transcriptionDelay, noiseReduction: "off" }),
  });
  if (!response.ok) {
    throw new Error("Realtime セッションを作成できませんでした");
  }
  return (await response.json()) as RealtimeSessionGrant;
}

/**
 * グラスの音声を WebSocket で文字起こしへ送り、結果を items として持つ。
 * 音声は 1 本にまとめて送る。話者ごとに分けると、判定の入れ替わりで文が細切れになる。
 */
export function useGlassesTranscription() {
  const [status, setStatus] = useState<RealtimeSocketStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<GlassesTranscriptItem[]>([]);
  const socketRef = useRef<RealtimeTranscriptionSocket<UtteranceMeta> | null>(
    null,
  );

  const stop = useCallback(() => {
    socketRef.current?.stop();
    socketRef.current = null;
    setStatus("idle");
    setError(null);
  }, []);

  const start = useCallback(
    async (options: {
      transcriptionDelay?: RealtimeTranscriptionDelay;
      onLog?: (event: string, data?: Record<string, unknown>) => void;
      /** 区切りの文字起こしが確定するたびに呼ぶ（空のときも）。 */
      onUtteranceFinal?: (
        itemId: string,
        text: string,
        meta: UtteranceMeta | null,
      ) => void;
    }) => {
      socketRef.current?.stop();
      const socket = new RealtimeTranscriptionSocket<UtteranceMeta>({
        requestSession: () =>
          requestRealtimeSession(options.transcriptionDelay),
        onStatus: (nextStatus, nextError) => {
          if (socketRef.current !== socket) {
            return;
          }
          setStatus(nextStatus);
          setError(nextError);
        },
        onPartial: (itemId, text) => {
          if (socketRef.current !== socket) {
            return;
          }
          const partial = normalizeCommonTranscriptErrors(text);
          setItems((current) => {
            if (current.some((item) => item.id === itemId)) {
              return current.map((item) =>
                item.id === itemId && !item.final
                  ? { ...item, text: partial }
                  : item,
              );
            }
            return [
              {
                id: itemId,
                source: "remote" as const,
                text: partial,
                final: false,
                createdAt: Date.now(),
                meta: null,
              },
              ...current,
            ].slice(0, maxItems);
          });
        },
        onFinal: (itemId, text, meta) => {
          if (socketRef.current !== socket) {
            return;
          }
          const transcript = normalizeTranscriptForSubmit(text);
          options.onUtteranceFinal?.(itemId, transcript, meta);
          setItems((current) => {
            const existing = current.some((item) => item.id === itemId);
            if (!transcript) {
              // 無音の区切り。途中経過も出ていなければ、何も足さない。
              return existing
                ? current.filter((item) => item.id !== itemId)
                : current;
            }
            if (existing) {
              return current.map((item) =>
                item.id === itemId
                  ? { ...item, text: transcript, final: true, meta }
                  : item,
              );
            }
            return [
              {
                id: itemId,
                source: "remote" as const,
                text: transcript,
                final: true,
                createdAt: Date.now(),
                meta,
              },
              ...current,
            ].slice(0, maxItems);
          });
        },
        onLog: options.onLog,
      });
      socketRef.current = socket;
      try {
        await socket.start();
      } catch (caught) {
        if (socketRef.current === socket) {
          socketRef.current = null;
          setStatus("idle");
        }
        throw caught;
      }
    },
    [],
  );

  /**
   * 確定した区切りの文字を、やり直した文字起こしに置き換える。空の区切りとして消していた
   * ときは、新しい発話として足す。
   */
  const replaceText = useCallback(
    (itemId: string, text: string, meta: UtteranceMeta | null) => {
      const transcript = normalizeTranscriptForSubmit(text);
      if (!transcript) {
        return;
      }
      setItems((current) => {
        if (current.some((item) => item.id === itemId)) {
          return current.map((item) =>
            item.id === itemId
              ? { ...item, text: transcript, final: true, meta }
              : item,
          );
        }
        return [
          {
            id: itemId,
            source: "remote" as const,
            text: transcript,
            final: true,
            createdAt: Date.now(),
            meta,
          },
          ...current,
        ].slice(0, maxItems);
      });
    },
    [],
  );

  /** グラスから届いた PCM16（16kHz）のフレームを送る。 */
  const append = useCallback((bytes: Uint8Array) => {
    socketRef.current?.append(bytes);
  }, []);

  /** いままでの音声を 1 つの発話として確定する。送れたら true。 */
  const commit = useCallback(
    (meta: UtteranceMeta): boolean => socketRef.current?.commit(meta) ?? false,
    [],
  );

  /** 前面に戻ったときに呼ぶ。切れていれば、待たずにつなぎ直す。 */
  const ensureConnected = useCallback(() => {
    socketRef.current?.ensureConnected();
  }, []);

  const stats = useCallback(() => socketRef.current?.stats() ?? null, []);

  useEffect(
    () => () => {
      socketRef.current?.stop();
      socketRef.current = null;
    },
    [],
  );

  return {
    status,
    error,
    items,
    start,
    stop,
    append,
    commit,
    replaceText,
    ensureConnected,
    stats,
  };
}
