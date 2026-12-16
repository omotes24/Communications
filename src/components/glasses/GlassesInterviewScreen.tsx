"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";

import { normalizeTranscriptForSubmit } from "@/components/audio/transcript-auto-submit";
import {
  useRealtimeTranscription,
  type TranscriptItem,
} from "@/components/audio/use-realtime-transcription";
import { HudPreview } from "@/components/glasses/HudPreview";
import {
  glassesTurnQuestion,
  useGlassesInterview,
} from "@/components/glasses/use-glasses-interview";
import {
  useGlassesTranscription,
  type GlassesTranscriptItem,
  type UtteranceMeta,
} from "@/components/glasses/use-glasses-transcription";
import { PageHeader } from "@/components/layout/PageHeader";
import { requestMicrophone, stopMediaStream } from "@/lib/audio/media";
import { AudioStats, GlassesDiagnostics } from "@/lib/glasses/diagnostics";
import {
  EvenHud,
  type GlassesMicSource,
  type HudGesture,
} from "@/lib/glasses/even-hud";
import { formatHudEmphasis } from "@/lib/glasses/hud-text";
import {
  buildHudFrame,
  buildTurnScript,
  scriptPageCount,
  scriptPageForLine,
  scriptPageStartLine,
  stepHudPageIndex,
  type HudMemo,
  type HudPhase,
  type HudTurn,
  type HudView,
} from "@/lib/glasses/hud-view";
import { OwnVoiceDetector } from "@/lib/glasses/own-voice";
import { pcm16DurationSeconds, pcm16RmsLevel } from "@/lib/glasses/pcm";
import { PcmMediaStreamBridge } from "@/lib/glasses/pcm-media-stream";
import {
  advancePrompter,
  buildPrompterScript,
  confirmPrompter,
  createPrompterState,
  jumpPrompter,
  lineStartPosition,
  matchSpokenPosition,
  prompterFinished,
  prompterReadingLine,
  prompterSearchAhead,
  prompterTuning,
  type PrompterMode,
  type PrompterScript,
  type PrompterState,
} from "@/lib/glasses/prompter";
import {
  findQuestionCue,
  pickCueUtterances,
  stripCuePunctuation,
  stripLeadingCueMarker,
  textCoverage,
  type QuestionCue,
} from "@/lib/glasses/question-cue";
import {
  retranscribe,
  retryMinSpeechSeconds,
  retryReason,
  shouldUseRetriedText,
} from "@/lib/glasses/retranscribe";
import {
  endsWithSentenceMark,
  looksUnfinishedText,
  UtteranceCommitter,
  VoiceActivityDetector,
  type CommitReason,
} from "@/lib/glasses/voice-activity";
import type { RealtimeTranscriptionDelay } from "@/lib/openai/transcription-delay";
import { cn } from "@/lib/utils";

type HostState = "checking" | "glasses" | "browser";
type SessionState = "idle" | "starting" | "live" | "paused";
type WakeLockHandle = { release: () => Promise<void> };
/**
 * 文字起こしへ音声を送る経路。socket は PCM を WebSocket で直接送る（グラスの標準）。
 * webrtc は Web Audio で仮想マイクを作って送る予備の経路で、アプリが前面にあるあいだしか動かない。
 */
type AudioTransport = "socket" | "webrtc";

const cardClassName =
  "rounded-[18px] bg-white p-4 shadow-none ring-1 ring-black/[0.06]";
const primaryButtonClassName =
  "rounded-full bg-[var(--accent)] px-5 py-2.5 text-sm font-semibold text-[var(--accent-on)] disabled:opacity-40";
const secondaryButtonClassName =
  "rounded-full bg-[#f5f5f7] px-5 py-2.5 text-sm font-semibold text-[#1d1d1f] ring-1 ring-black/[0.06] disabled:opacity-40";
const optionClassName =
  "flex items-center gap-2.5 rounded-xl bg-[#f5f5f7] px-3 py-2.5 text-sm font-medium text-[#1d1d1f]";
const optionOnClassName = "ring-2 ring-[var(--accent)]";

/** 原稿を最後まで読み終えてから、グラスの表示を消すまでの間。 */
const finishDelayMs = 2500;
/** 診断記録に音声の統計を流す間隔（250ms の刻みで数える）。 */
const audioStatsEveryTicks = 20;
/** 声の入ったフレームのうち、本人が話していた割合がこれ以上なら、本人の発話として扱う。 */
const ownUtteranceShare = 0.5;
/** スマホの画面に出しておく文字起こしの行数。 */
const transcriptPreviewLines = 4;
/**
 * 音声を送るまでに置く遅れ（秒）。本人の声だと分かるのは話し始めて 0.15〜0.3 秒たってから
 * なので、遅らせて送らないと、話し始めの音（「点数、そうですね」の「点数」など）が前の
 * 区切りに入って、文字にならない。遅らせておけば、本人の声だと分かったところで、まだ
 * 送っていない話し始めの音ごと本人の発話に入れられる。
 */
const ownOnsetLookbackSeconds = 0.4;

type QueuedFrame = {
  pcm: Uint8Array;
  level: number;
  isSelf: boolean;
  own: boolean;
  speech: boolean;
  frameSeconds: number;
};

/** 文字起こしのやり直しのために取っておく、1 区切りの音声の上限（PCM16・16kHz で 22 秒）。 */
const maxRetryAudioBytes = 22 * 16_000 * 2;
/** やり直しのために音声を取っておく区切りの数。 */
const maxRetryAudioItems = 6;

/**
 * 質問を出してからこの間は、助詞で続く言い方を言い直しとみなさない。答え始めは
 * 質問の 10〜15 秒あとになることがある（回答案を読んでから話し始めるため）。
 */
const cueStrictAfterQuestionMs = 45_000;
/** これより短い言い直し（「取り組み」）は、回答案の読み上げかどうかを比べない。 */
const minReadingPhraseLength = 6;
/**
 * 「そうですね、XX」の XX がこの長さ以上で、読み上げている回答案にほぼそのまま（2 文字ずつの
 * 並びの 8 割以上が）書いてあれば、言い直しではなく読み上げの始まりとみなす。
 */
const minReadingTopicLength = 5;
const readingTopicCoverage = 0.8;
/** 同じ言い直しを、この時間のうちは二度使わない。 */
const cueRepeatWindowMs = 20_000;

/**
 * 無音の区切りを確定したときに返る、中身のない文字起こしを捨てる。
 * 残すと、質問の前半と後半のあいだに挟まって 1 つの文としてつながらなくなる。
 */
function dropEmptyFinalItems<Item extends TranscriptItem>(
  items: Item[],
): Item[] {
  return items.filter(
    (item) => !item.final || normalizeTranscriptForSubmit(item.text).length > 1,
  );
}

/** グラスをかけている本人の発話かどうか（グラスの話者判定と、声の大きさで見分けたもの）。 */
function isOwnUtterance(item: GlassesTranscriptItem): boolean {
  const share = item.meta?.ownShare;
  return typeof share === "number" && share >= ownUtteranceShare;
}

function emptyUtterance() {
  return {
    speechFrames: 0,
    selfFrames: 0,
    ownFrames: 0,
    speechSeconds: 0,
    levelSum: 0,
  };
}

function toErrorMessage(caught: unknown, fallback: string): string {
  return caught instanceof Error ? caught.message : fallback;
}

export function GlassesInterviewScreen({
  diagnostics = false,
}: {
  /** 診断記録（文字起こしと所要時間）をサーバーのファイルに残す。 */
  diagnostics?: boolean;
}) {
  // グラスの音声は、PCM を WebSocket で直接送る。音声は 1 本にまとめる（話者の判定は
  // フレームごとに入れ替わるので、判定どおりに 2 本へ分けると文が細切れになる）。
  const glassesTranscription = useGlassesTranscription();
  const {
    start: startGlassesTranscription,
    stop: stopGlassesTranscription,
    append: appendGlassesAudio,
    commit: commitGlassesUtterance,
    replaceText: replaceGlassesText,
    ensureConnected: ensureGlassesConnected,
    stats: glassesSocketStats,
  } = glassesTranscription;
  // グラスなしでこの端末のマイクを使うとき、および WebSocket でつながらないときの予備。
  const transcription = useRealtimeTranscription();
  const {
    start: startTranscription,
    stop: stopTranscription,
    commit: commitTranscription,
  } = transcription;
  const [hostState, setHostState] = useState<HostState>("checking");
  const [hostError, setHostError] = useState<string | null>(null);
  const [session, setSession] = useState<SessionState>("idle");
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [transport, setTransport] = useState<AudioTransport | null>(null);
  // 本人の声は、グラスの話者判定と声の大きさの両方で見分ける（判定だけでは外れる）。
  const [excludeSelf, setExcludeSelf] = useState(true);
  const [questionCue, setQuestionCue] = useState(true);
  // 文字起こしの待ち（delay）。low は途中経過が早く届くので、言いかけの判定（区切りを待つか）
  // が正しく働き、質問の終わりまで 1 つの文で取れる。実際の面接動画で high より速く、同じかより
  // 正確だった。
  const [transcriptionDelay, setTranscriptionDelay] =
    useState<RealtimeTranscriptionDelay>("low");
  const [view, setView] = useState<HudView>("script");
  const [micSource, setMicSource] = useState<GlassesMicSource>("glasses");
  // index が null のあいだは、読んでいる位置に合わせてページを自動で送る。
  const [page, setPage] = useState<{
    turnId: string | null;
    index: number | null;
  }>({ turnId: null, index: null });
  // 原稿の本文の何行目を読んでいるか。
  const [reading, setReading] = useState<{
    turnId: string | null;
    line: number;
  }>({ turnId: null, line: 0 });
  const [finishedTurnId, setFinishedTurnId] = useState<string | null>(null);
  const [sessionSeconds, setSessionSeconds] = useState(0);
  const [answerSeconds, setAnswerSeconds] = useState(0);
  const [inputLevel, setInputLevel] = useState(0);
  const [speakerRoleSeen, setSpeakerRoleSeen] = useState(false);
  const [manualQuestion, setManualQuestion] = useState("");

  const hudRef = useRef<EvenHud | null>(null);
  const pcmBridgeRef = useRef<PcmMediaStreamBridge | null>(null);
  const transportRef = useRef<AudioTransport | null>(null);
  const browserMicRef = useRef<MediaStream | null>(null);
  const wakeLockRef = useRef<WakeLockHandle | null>(null);
  const sessionRef = useRef<SessionState>("idle");
  const excludeSelfRef = useRef(true);
  // 回答を読み上げた時間の時計。本人が話しているフレームの長さを足していく
  // （本人の声を見分けられないときは、声の入ったフレームすべて）。
  const speechSecondsRef = useRef(0);
  const ownVoiceRef = useRef<OwnVoiceDetector | null>(null);
  const ownSpeakingRef = useRef(false);
  const cueStateRef = useRef({
    usedIds: new Set<string>(),
    lastPhrase: "",
    lastAt: 0,
  });
  // いま途中まで届いている文字起こし（まだ確定していないもの）。
  const livePartialRef = useRef("");
  /**
   * いま送っている区切り（まだ確定していない発話）の文字起こしの途中経過。確定したあとに
   * 届く前の区切りの途中経過は含めない。区切りを早めるか待つかの判断に使う。
   */
  const currentPartialRef = useRef("");
  const lastCommitAtRef = useRef(0);
  // 読み上げ位置を数え始めた質問。回答案が届いた時点から数える。
  const prompterTurnRef = useRef<string | null>(null);
  const levelRef = useRef(0);
  const speakerRoleSeenRef = useRef(false);
  const prompterRef = useRef<PrompterState>(createPrompterState());
  const prompterInputRef = useRef<{
    turnId: string | null;
    script: PrompterScript | null;
    loading: boolean;
    spoken: string[];
  }>({ turnId: null, script: null, loading: false, spoken: [] });
  const finishTimerRef = useRef<number | null>(null);
  const micSourceRef = useRef<GlassesMicSource>("glasses");
  // 話の切れ目で文字起こしを確定させるための、声の検出と確定のタイミング。
  const voiceRef = useRef<VoiceActivityDetector | null>(null);
  const committerRef = useRef<UtteranceCommitter | null>(null);
  // いまの区切り（発話）で、声の入っていたフレームと、そのうち「自分の声」とされた数。
  const utteranceRef = useRef(emptyUtterance());
  /** まだ送っていない音声（ownOnsetLookbackSeconds ぶん）。 */
  const audioQueueRef = useRef<QueuedFrame[]>([]);
  /** いまの区切りで送った音声（文字起こしをやり直すときに使う）。 */
  const itemAudioRef = useRef<Uint8Array[]>([]);
  const itemAudioBytesRef = useRef(0);
  const commitSeqRef = useRef(0);
  /** 確定の通し番号ごとに取っておく、相手の声の区切りの音声。 */
  const retryAudioRef = useRef(new Map<number, Uint8Array>());
  const appendAudioRef = useRef<(bytes: Uint8Array) => void>(() => {});
  const commitHandlerRef = useRef<(meta: UtteranceMeta) => boolean>(
    () => false,
  );
  const statusProbeRef = useRef<() => Record<string, unknown>>(() => ({}));
  const diagnosticsRef = useRef<GlassesDiagnostics | null>(null);
  const audioStatsRef = useRef<AudioStats | null>(null);
  const tickCountRef = useRef(0);
  const loggedItemsRef = useRef<Set<string>>(new Set());
  const loggedTurnsRef = useRef<
    Map<string, { startedAt: number; firstText: boolean; done: boolean }>
  >(new Map());
  const pollCommitsRef = useRef<(nowMs: number) => void>(() => {});
  const cutUtteranceRef = useRef<(nowMs: number) => void>(() => {});
  const gestureHandlerRef = useRef<(gesture: HudGesture) => void>(() => {});
  const exitHandlerRef = useRef<() => void>(() => {});
  const foregroundHandlerRef = useRef<() => void>(() => {});

  const activeItems = useMemo<GlassesTranscriptItem[]>(
    () =>
      transport === "socket"
        ? glassesTranscription.items
        : transcription.items.map((item) => ({ ...item, meta: null })),
    [glassesTranscription.items, transcription.items, transport],
  );
  // 本人の発話は、質問の検知に回さず、読み上げ位置の追跡に使う。だれの発話かは確定した
  // ときに決まるので、見分けるあいだは確定した発話だけを質問の検知に回す。
  const separateOwnVoice =
    excludeSelf && speakerRoleSeen && transport === "socket";
  const remoteItems = useMemo(
    () =>
      dropEmptyFinalItems(
        separateOwnVoice
          ? activeItems.filter((item) => item.final && !isOwnUtterance(item))
          : activeItems,
      ),
    [activeItems, separateOwnVoice],
  );
  const transcriptLines = useMemo(
    () =>
      activeItems
        .filter((item) => item.text.trim())
        .slice(0, transcriptPreviewLines)
        .reverse(),
    [activeItems],
  );
  const interview = useGlassesInterview({
    items: remoteItems,
    autoSubmit: session === "live",
    // 原稿表示は出てきた本文をそのまま読むので、本文を要点より先に書かせる。
    answerFirst: view === "script",
  });
  const latestTurn = interview.latestTurn;
  const latestTurnId = latestTurn?.id ?? null;

  // PC などで変えたスロットを、いま読み直す。開いている間は自動でも読み直しているので、
  // すぐ反映したいときのためのボタン（ページは読み込み直さない）。
  const [refreshingStorage, setRefreshingStorage] = useState(false);
  const refreshInterviewStorage = interview.refreshStorage;
  const refreshStorage = useCallback(() => {
    setRefreshingStorage(true);
    void refreshInterviewStorage()
      .catch(() => undefined)
      .finally(() => setRefreshingStorage(false));
  }, [refreshInterviewStorage]);

  const hudTurn = useMemo<HudTurn | null>(() => {
    if (!latestTurn) {
      return null;
    }
    return {
      question: glassesTurnQuestion(latestTurn),
      talkingPoints: latestTurn.draft.talkingPoints ?? [],
      answer: latestTurn.draft.answer ?? "",
      loading: latestTurn.loading,
      error: latestTurn.error,
    };
  }, [latestTurn]);

  // 面接前学習の要点を、会社ごとのカンペとしてグラスに出す。
  const activeCompany = interview.activeCompany;
  const learning = interview.learning;
  const hudMemo = useMemo<HudMemo | null>(() => {
    if (!activeCompany || !learning) {
      return null;
    }
    const name = activeCompany.companyName || activeCompany.label;
    return {
      title: activeCompany.targetRole
        ? `${name}（${activeCompany.targetRole}）`
        : name,
      points: learning.keyPoints,
    };
  }, [activeCompany, learning]);

  // 全文を出すときの原稿と、読み上げ位置を追うための照合用の原稿。
  const script = useMemo(
    () => (hudTurn && view === "script" ? buildTurnScript(hudTurn) : null),
    [hudTurn, view],
  );
  const prompterScript = useMemo(
    () =>
      script && !script.placeholder
        ? buildPrompterScript(script.lines.slice(script.bodyStart))
        : null,
    [script],
  );
  // 質問が出たあとに認識した、本人の声の文字。回答案と文が合う発話（interview.ownReadingText）
  // のほかに、本人の発話と見分けたものを読み上げとして扱う。
  const turnCreatedAt = latestTurn?.createdAt ?? 0;
  const selfSpoken = useMemo(
    () =>
      separateOwnVoice
        ? activeItems
            .filter(
              (item) =>
                item.final &&
                item.createdAt >= turnCreatedAt &&
                isOwnUtterance(item),
            )
            .sort((left, right) => left.createdAt - right.createdAt)
            .map((item) => item.text)
            .join("")
        : "",
    [activeItems, separateOwnVoice, turnCreatedAt],
  );
  const livePartial = useMemo(
    () => activeItems.find((item) => !item.final)?.text ?? "",
    [activeItems],
  );

  // 本人が「挫折、そうですね」「そうですね、志望理由」のように話題を言い直したら、
  // その話題の質問として回答案を出す。面接官の声を聞き取れなかったときの手立て。
  const submitQuestionCue = interview.submitQuestionCue;
  const latestAnswer = latestTurn?.draft.answer ?? "";
  useEffect(() => {
    if (!questionCue || session !== "live") {
      return;
    }
    const now = Date.now();
    const cueState = cueStateRef.current;
    // 面接官が最後に話したあとの、本人の直近の発話を見る。話者の判定が届かないとき
    // （スマホのマイク）は、だれの発話か分からないので、すべて本人の発話として見る。
    const picked = pickCueUtterances(
      activeItems
        .filter((item) => item.final && item.text.trim())
        .map((item) => ({
          id: item.id,
          text: item.text,
          createdAt: item.createdAt,
          own: !speakerRoleSeen || isOwnUtterance(item),
        })),
      { now, usedIds: cueState.usedIds },
    );
    for (const id of picked.consumed) {
      cueState.usedIds.add(id);
    }
    const partialItem = activeItems.find((item) => !item.final);
    let partial =
      partialItem &&
      !cueState.usedIds.has(partialItem.id) &&
      (!speakerRoleSeen || ownSpeakingRef.current)
        ? partialItem.text
        : "";
    if (partial && picked.utterances.length === 0 && picked.followsCue) {
      // 言い直し（「挫折」）のすぐあとの「そうですね、…」は、その言い直しの続き。
      partial = stripLeadingCueMarker(partial);
    }
    // 質問を出したばかり（面接官の声からでも、言い直しからでも）のときは、
    // 「そうですね、趣味は、…」のような答え始めを言い直しと取り違えないよう、
    // 助詞で続かない言い方（「そうですね、趣味、」「趣味、そうですね」）だけにする。
    const strict =
      latestTurn !== null &&
      now - latestTurn.createdAt < cueStrictAfterQuestionMs;
    // つなげた形から探し、なければ新しい発話だけで探す。前の答えの終わりとつながって
    // 「そうですね」が後ろにずれると、言い直しとみなせなくなるため。
    let cue: QuestionCue | null = null;
    for (
      let count = picked.utterances.length;
      count >= 0 && cue === null;
      count -= 1
    ) {
      const text =
        picked.utterances
          .slice(picked.utterances.length - count)
          .map((utterance) => utterance.text)
          .join("") + partial;
      if (text.trim()) {
        cue = findQuestionCue(text, { final: !partial, strict });
      }
    }
    if (!cue) {
      return;
    }
    for (const utterance of picked.utterances) {
      cueState.usedIds.add(utterance.id);
    }
    if (partialItem && partial) {
      cueState.usedIds.add(partialItem.id);
    }
    const phrase = stripCuePunctuation(cue.phrase);
    if (
      phrase === cueState.lastPhrase &&
      now - cueState.lastAt < cueRepeatWindowMs
    ) {
      return;
    }
    cueState.lastPhrase = phrase;
    cueState.lastAt = now;
    // 読み上げている回答案に同じ言い方が書いてあれば、言い直しではなく読み上げ。
    // 「取り組み」のような短い言い方は回答案にもよく出るので、短いものは比べない
    // （質問を出したあとに「取り組み、そうですね」と言い直したのを、読み上げと取り違えた）。
    // 「そうですね、XX」は答えを読み始めるときと同じ形なので、XX だけを回答案と比べる。
    const reading = cue.markerFirst
      ? cue.topic.length >= minReadingTopicLength &&
        textCoverage(cue.topic, latestAnswer) >= readingTopicCoverage
      : phrase.length >= minReadingPhraseLength &&
        stripCuePunctuation(latestAnswer).includes(phrase);
    const result = reading ? "reading" : submitQuestionCue(cue.topic);
    diagnosticsRef.current?.log("cue", {
      topic: cue.topic,
      phrase: cue.phrase,
      kind: cue.kind,
      result,
    });
  }, [
    activeItems,
    latestAnswer,
    latestTurn,
    questionCue,
    session,
    speakerRoleSeen,
    submitQuestionCue,
  ]);
  const readingLine = reading.turnId === latestTurnId ? reading.line : 0;
  const finished = latestTurnId !== null && finishedTurnId === latestTurnId;
  const autoPageIndex =
    script && !finished
      ? scriptPageForLine(script.bodyStart + readingLine, script.lines.length)
      : 0;

  const transcriptionStatus =
    transport === "socket" ? glassesTranscription.status : transcription.status;
  const transcriptionError =
    transport === "socket" ? glassesTranscription.error : transcription.error;
  // つなぎ直し中の知らせは、エラーとしては出さない（下の接続の表示で伝える）。
  const errorMessage =
    sessionError ??
    (transcriptionStatus === "reconnecting" ? null : transcriptionError);
  const phase: HudPhase =
    session === "idle"
      ? sessionError
        ? "error"
        : "idle"
      : session === "paused"
        ? "paused"
        : session === "starting" || transcriptionStatus === "connecting"
          ? "connecting"
          : transcriptionStatus === "error"
            ? "error"
            : "listening";
  // 途中で接続が切れても、読んでいる回答案は消さない。状態の表示だけを変える。
  const linkLost = session === "live" && transcriptionStatus === "reconnecting";

  const frame = useMemo(
    () =>
      buildHudFrame({
        phase,
        sessionSeconds,
        answerSeconds,
        questionCount: interview.turns.length,
        // 読み終えた回答案は消し、次の質問を待つ表示に戻す。
        turn: finished ? null : hudTurn,
        view,
        memo: hudMemo,
        // 手で動かしていなければ、読んでいる位置のページを出す。
        pageIndex:
          page.turnId === latestTurnId && page.index !== null
            ? page.index
            : autoPageIndex,
        message: errorMessage,
        linkLost,
      }),
    [
      answerSeconds,
      autoPageIndex,
      errorMessage,
      finished,
      hudMemo,
      hudTurn,
      interview.turns.length,
      latestTurnId,
      linkLost,
      page,
      phase,
      sessionSeconds,
      view,
    ],
  );

  /** 読み上げた時間の時計。グラスなしでは声の検出が無いので、経過時間で代える。 */
  const speechClock = useCallback(
    () =>
      voiceRef.current ? speechSecondsRef.current : performance.now() / 1000,
    [],
  );

  /**
   * 読み上げ位置の進め方。本人の声を見分けられるときは、話した時間で進める。
   * 見分けられないとき（スマホのマイク、グラスなし）は、文字が原稿と合ったところまで。
   */
  const prompterMode = useCallback(
    (): PrompterMode =>
      ownVoiceRef.current && speakerRoleSeenRef.current ? "voice" : "confirmed",
    [],
  );

  const clearFinishTimer = useCallback(() => {
    if (finishTimerRef.current) {
      window.clearTimeout(finishTimerRef.current);
      finishTimerRef.current = null;
    }
  }, []);

  /** 話した時間と認識した文字から読み上げ位置を進め、表示に反映する。 */
  const trackReading = useCallback(() => {
    const {
      turnId,
      script: target,
      loading,
      spoken,
    } = prompterInputRef.current;
    if (!turnId || !target) {
      return;
    }
    const clock = speechClock();
    const mode = prompterMode();
    if (prompterTurnRef.current !== turnId) {
      // 回答案が届いた。ここから読み始めるものとして、位置と時計を数え直す。
      prompterTurnRef.current = turnId;
      prompterRef.current = createPrompterState(clock);
    }
    let state = prompterRef.current;
    // 本人が話している最中は、まだ確定していない文字も照合に使う。
    const texts =
      mode === "voice" && ownSpeakingRef.current && livePartialRef.current
        ? [...spoken, livePartialRef.current]
        : spoken;
    for (const text of texts) {
      const matched = matchSpokenPosition(
        target,
        text,
        state.confirmed,
        mode === "voice" ? prompterSearchAhead(state) : undefined,
      );
      if (matched !== null) {
        state = confirmPrompter(state, matched, clock, mode);
      }
    }
    state = advancePrompter(state, clock, mode);
    prompterRef.current = state;

    const line = prompterReadingLine(target, state, mode);
    setReading((current) =>
      current.turnId === turnId && current.line === line
        ? current
        : { turnId, line },
    );
    const finishedReading = !loading && prompterFinished(target, state, mode);
    if (mode === "voice" && ownSpeakingRef.current) {
      // まだ話している。推定が先に終わりへ着いていても、回答案は消さない。
      if (finishTimerRef.current) {
        window.clearTimeout(finishTimerRef.current);
        finishTimerRef.current = null;
      }
      return;
    }
    if (finishedReading && !finishTimerRef.current) {
      finishTimerRef.current = window.setTimeout(() => {
        finishTimerRef.current = null;
        setFinishedTurnId(turnId);
        setPage({ turnId, index: null });
      }, finishDelayMs);
    }
  }, [prompterMode, speechClock]);

  /** いままでの音声を 1 つの発話として確定し、グラス側で分かったことを付ける。 */
  const commitUtterance = useCallback((reason: CommitReason) => {
    const utterance = utteranceRef.current;
    utteranceRef.current = emptyUtterance();
    lastCommitAtRef.current = Date.now();
    currentPartialRef.current = "";
    const share = (count: number) =>
      speakerRoleSeenRef.current && utterance.speechFrames > 0
        ? Number((count / utterance.speechFrames).toFixed(2))
        : null;
    const ownShare = share(utterance.ownFrames);
    const speechSeconds = Number(utterance.speechSeconds.toFixed(2));
    const seq = (commitSeqRef.current += 1);
    // 相手の声の区切りは、文字起こしが落ちたときにやり直せるよう、音声を取っておく。
    const chunks = itemAudioRef.current;
    itemAudioRef.current = [];
    itemAudioBytesRef.current = 0;
    if (
      transportRef.current === "socket" &&
      (ownShare === null || ownShare < ownUtteranceShare) &&
      speechSeconds >= retryMinSpeechSeconds
    ) {
      const audio = new Uint8Array(
        chunks.reduce((sum, chunk) => sum + chunk.length, 0),
      );
      let offset = 0;
      for (const chunk of chunks) {
        audio.set(chunk, offset);
        offset += chunk.length;
      }
      const kept = retryAudioRef.current;
      kept.set(seq, audio);
      while (kept.size > maxRetryAudioItems) {
        const oldest = kept.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        kept.delete(oldest);
      }
    }
    const sent = commitHandlerRef.current({
      reason,
      speechSeconds,
      selfShare: share(utterance.selfFrames),
      ownShare,
      level:
        utterance.speechFrames > 0
          ? Number((utterance.levelSum / utterance.speechFrames).toFixed(4))
          : 0,
      seq,
    });
    audioStatsRef.current?.commit(sent ? "sent" : "skipped", reason);
  }, []);

  /**
   * 区切りの文字起こしが確定した。相手の声の区切りで、声の長さに比べて文字が少なすぎる
   * （残響や BGM で文字起こしが落ちた）とき、または声が長いのに質問として拾えなかった
   * ときは、取っておいた音声で文字起こしをやり直す。
   */
  const utteranceFinalRef = useRef<
    (itemId: string, text: string, meta: UtteranceMeta | null) => void
  >(() => {});
  useEffect(() => {
    utteranceFinalRef.current = (itemId, text, meta) => {
      const seq = meta?.seq;
      if (!meta || seq === undefined) {
        return;
      }
      const audio = retryAudioRef.current.get(seq);
      if (!audio) {
        return;
      }
      retryAudioRef.current.delete(seq);
      const reason = retryReason(text, meta.speechSeconds);
      if (!reason) {
        return;
      }
      const startedAt = performance.now();
      void retranscribe(audio).then((retried) => {
        const before = normalizeTranscriptForSubmit(text);
        const after = retried ? normalizeTranscriptForSubmit(retried) : "";
        const used = shouldUseRetriedText(before, after, reason);
        diagnosticsRef.current?.log("retry", {
          seq,
          reason,
          before,
          after,
          used,
          ms: Math.round(performance.now() - startedAt),
        });
        if (used && sessionRef.current === "live") {
          replaceGlassesText(itemId, after, { ...meta, retried: true });
        }
      });
    };
  }, [replaceGlassesText]);

  /** 話の切れ目に来ていたら、いままでの音声を 1 つの発話として確定する。 */
  const pollCommits = useCallback(
    (nowMs: number) => {
      const reason = committerRef.current?.poll(nowMs);
      if (reason) {
        commitUtterance(reason);
      }
    },
    [commitUtterance],
  );

  /** 話し手が替わった。相手の質問と本人の回答が、同じ発話に混ざらないように区切る。 */
  const cutUtterance = useCallback(
    (nowMs: number) => {
      const reason = committerRef.current?.cut(nowMs);
      if (reason) {
        commitUtterance(reason);
      }
    },
    [commitUtterance],
  );

  /** 画面を消さないようにする。前面に戻るたびに取り直す（裏に回ると外れるため）。 */
  const acquireWakeLock = useCallback(async (): Promise<boolean> => {
    const wakeLock = (
      navigator as Navigator & {
        wakeLock?: { request: (type: "screen") => Promise<WakeLockHandle> };
      }
    ).wakeLock;
    if (!wakeLock) {
      return false;
    }
    void wakeLockRef.current?.release().catch(() => undefined);
    wakeLockRef.current = await wakeLock.request("screen").catch(() => null);
    return wakeLockRef.current !== null;
  }, []);

  const releaseWakeLock = useCallback(() => {
    void wakeLockRef.current?.release().catch(() => undefined);
    wakeLockRef.current = null;
  }, []);

  const stopAudio = useCallback(async () => {
    stopGlassesTranscription();
    stopTranscription();
    stopMediaStream(browserMicRef.current);
    browserMicRef.current = null;
    await hudRef.current?.setMicrophone(false).catch(() => false);
  }, [stopGlassesTranscription, stopTranscription]);

  const startAudio = useCallback(async () => {
    const hud = hudRef.current;
    if (!hud) {
      // グラスなし。この端末のマイクを、ブラウザの文字起こし（話の切れ目で確定）で聞く。
      const stream = await requestMicrophone();
      browserMicRef.current = stream;
      voiceRef.current = null;
      committerRef.current = null;
      ownVoiceRef.current = null;
      ownSpeakingRef.current = false;
      transportRef.current = "webrtc";
      setTransport("webrtc");
      await startTranscription(stream, "remote", {
        transcriptionDelay,
        commitMode: "utterance",
      });
      diagnosticsRef.current?.log("start", {
        host: "browser",
        transport: "webrtc",
        view,
        transcriptionDelay,
      });
      return;
    }

    // 予備の経路（Web Audio）は、ボタンを押した処理の中で起こしておかないと iOS で動かない。
    // 先に用意だけしておき、WebSocket でつながったら使わずに閉じる。
    let bridge: PcmMediaStreamBridge | null = null;
    try {
      bridge = pcmBridgeRef.current ?? new PcmMediaStreamBridge();
      pcmBridgeRef.current = bridge;
      await bridge.resume();
    } catch {
      void bridge?.close();
      bridge = null;
      pcmBridgeRef.current = null;
    }

    // 話の切れ目でこちらから確定を送る。一定間隔で機械的に区切るより、単語の途中で
    // 切れないぶん認識が正確になる。
    micSourceRef.current = micSource;
    voiceRef.current = new VoiceActivityDetector();
    // 文字起こしの途中経過が言いかけで終わっているあいだは、言い終わりの区切りを少し待つ。
    committerRef.current = new UtteranceCommitter(performance.now(), {
      holdEnd: () => looksUnfinishedText(currentPartialRef.current),
      endEarly: () => endsWithSentenceMark(currentPartialRef.current),
    });
    ownVoiceRef.current = new OwnVoiceDetector();
    ownSpeakingRef.current = false;
    utteranceRef.current = emptyUtterance();
    audioQueueRef.current = [];
    itemAudioRef.current = [];
    itemAudioBytesRef.current = 0;
    retryAudioRef.current.clear();

    let nextTransport: AudioTransport = "socket";
    let socketError: string | null = null;
    try {
      await startGlassesTranscription({
        transcriptionDelay,
        onLog: (event, data) => diagnosticsRef.current?.log(event, data),
        onUtteranceFinal: (itemId, text, meta) =>
          utteranceFinalRef.current(itemId, text, meta),
      });
    } catch (caught) {
      socketError = toErrorMessage(caught, "接続できませんでした");
      nextTransport = "webrtc";
    }
    if (nextTransport === "socket") {
      void bridge?.close();
      pcmBridgeRef.current = null;
    } else {
      if (!bridge || typeof RTCPeerConnection === "undefined") {
        throw new Error(`文字起こしに接続できませんでした（${socketError}）`);
      }
      await startTranscription(bridge.createStream(), "remote", {
        transcriptionDelay,
        commitMode: "manual",
        noiseReduction: "off",
      });
    }
    transportRef.current = nextTransport;
    setTransport(nextTransport);

    if (!(await hud.setMicrophone(true, micSource))) {
      throw new Error(
        micSource === "phone"
          ? "スマホのマイクを開けませんでした"
          : "グラスのマイクを開けませんでした",
      );
    }
    diagnosticsRef.current?.log("start", {
      host: "glasses",
      micSource,
      view,
      transcriptionDelay,
      transport: nextTransport,
      socketError,
      excludeSelf: excludeSelfRef.current,
    });
  }, [
    micSource,
    startGlassesTranscription,
    startTranscription,
    transcriptionDelay,
    view,
  ]);

  const start = useCallback(async () => {
    if (sessionRef.current === "idle") {
      // 終了後の開始は新しいセッションとして数え直す。一時停止からの再開は続きから。
      speechSecondsRef.current = 0;
      setSessionSeconds(0);
      setAnswerSeconds(0);
    }
    setSessionError(null);
    setSession("starting");
    try {
      await startAudio();
      const wakeLock = await acquireWakeLock();
      diagnosticsRef.current?.log("wake-lock", { held: wakeLock });
      setSession("live");
    } catch (caught) {
      await stopAudio();
      setSessionError(toErrorMessage(caught, "開始できませんでした"));
      setSession("idle");
    }
  }, [acquireWakeLock, startAudio, stopAudio]);

  const pause = useCallback(async () => {
    setSession("paused");
    await stopAudio();
  }, [stopAudio]);

  const end = useCallback(async () => {
    setSession("idle");
    setSessionError(null);
    releaseWakeLock();
    await stopAudio();
    diagnosticsRef.current?.log("end");
    diagnosticsRef.current?.flush();
  }, [releaseWakeLock, stopAudio]);

  const movePage = useCallback(
    (delta: number) => {
      const next = stepHudPageIndex(frame.pageIndex, delta, frame.pageCount);
      const scriptPages =
        script && !finished ? scriptPageCount(script.lines.length) : 0;
      if (script && prompterScript && next < scriptPages) {
        // 原稿の中で手で動かしたら「いまここを読んでいる」という合図として扱い、
        // そこから自動送りを続ける。
        const line = Math.max(0, scriptPageStartLine(next) - script.bodyStart);
        clearFinishTimer();
        prompterTurnRef.current = latestTurnId;
        prompterRef.current = jumpPrompter(
          prompterRef.current,
          lineStartPosition(prompterScript, line) +
            prompterTuning.lineEntryChars,
          speechClock(),
        );
        setReading({ turnId: latestTurnId, line });
        setPage({ turnId: latestTurnId, index: null });
        return;
      }
      setPage({ turnId: latestTurnId, index: next });
    },
    [
      clearFinishTimer,
      finished,
      frame.pageCount,
      frame.pageIndex,
      latestTurnId,
      prompterScript,
      script,
      speechClock,
    ],
  );

  // グラスからのイベントは接続時に 1 度だけ購読し、最新の処理は ref 経由で呼ぶ。
  useEffect(() => {
    appendAudioRef.current = appendGlassesAudio;
    commitHandlerRef.current = (meta) =>
      transportRef.current === "socket"
        ? commitGlassesUtterance(meta)
        : commitTranscription();
    pollCommitsRef.current = pollCommits;
    cutUtteranceRef.current = cutUtterance;
    statusProbeRef.current = () => ({
      transport: transportRef.current,
      status: transcriptionStatus,
      socket: transportRef.current === "socket" ? glassesSocketStats() : null,
      bridge:
        transportRef.current === "webrtc"
          ? (pcmBridgeRef.current?.stats() ?? null)
          : null,
      visible: document.visibilityState,
      own: {
        speaking: ownSpeakingRef.current,
        threshold: Number((ownVoiceRef.current?.threshold() ?? 0).toFixed(4)),
        clock: Number(speechSecondsRef.current.toFixed(1)),
      },
      prompter: {
        mode: prompterMode(),
        position: Math.round(prompterRef.current.position),
        confirmed: prompterRef.current.confirmed,
        rate: Number(prompterRef.current.rate.toFixed(1)),
      },
    });
  }, [
    appendGlassesAudio,
    commitGlassesUtterance,
    commitTranscription,
    cutUtterance,
    glassesSocketStats,
    pollCommits,
    prompterMode,
    transcriptionStatus,
  ]);

  // 診断記録。サーバーで有効にしてあるときだけ、文字起こしと所要時間を送る。
  useEffect(() => {
    const recorder = new GlassesDiagnostics(diagnostics);
    diagnosticsRef.current = recorder;
    audioStatsRef.current = diagnostics ? new AudioStats() : null;
    return () => {
      recorder.dispose();
      diagnosticsRef.current = null;
      audioStatsRef.current = null;
    };
  }, [diagnostics]);

  useEffect(() => {
    const recorder = diagnosticsRef.current;
    if (!recorder?.enabled) {
      return;
    }
    for (const item of activeItems) {
      if (item.final && !loggedItemsRef.current.has(item.id)) {
        loggedItemsRef.current.add(item.id);
        recorder.log("item", {
          text: item.text,
          reason: item.meta?.reason ?? null,
          speechSeconds: item.meta?.speechSeconds ?? null,
          selfShare: item.meta?.selfShare ?? null,
          ownShare: item.meta?.ownShare ?? null,
          level: item.meta?.level ?? null,
          treatedAsOwn: separateOwnVoice && isOwnUtterance(item),
        });
      }
    }
  }, [activeItems, separateOwnVoice]);

  useEffect(() => {
    const recorder = diagnosticsRef.current;
    if (!recorder?.enabled) {
      return;
    }
    for (const turn of interview.turns) {
      let entry = loggedTurnsRef.current.get(turn.id);
      if (!entry) {
        entry = { startedAt: turn.createdAt, firstText: false, done: false };
        loggedTurnsRef.current.set(turn.id, entry);
        recorder.log("turn", {
          turnId: turn.id,
          source: turn.source,
          question: turn.question,
          classifiedQuestion: turn.classifiedQuestion,
          heardContext: turn.heardContext,
          sinceDetectedMs: Date.now() - turn.createdAt,
        });
      }
      if (!entry.firstText && turn.draft.answer) {
        entry.firstText = true;
        recorder.log("answer-first-text", {
          turnId: turn.id,
          sinceDetectedMs: Date.now() - entry.startedAt,
        });
      }
      if (!entry.done && !turn.loading) {
        entry.done = true;
        recorder.log("answer-done", {
          turnId: turn.id,
          sinceDetectedMs: Date.now() - entry.startedAt,
          answerLength: turn.draft.answer?.length ?? 0,
          error: turn.error,
        });
      }
    }
  }, [interview.turns]);

  useEffect(() => {
    sessionRef.current = session;
    excludeSelfRef.current = excludeSelf;
    gestureHandlerRef.current = (gesture) => {
      if (gesture === "next") {
        movePage(1);
      } else if (gesture === "prev") {
        movePage(-1);
      } else if (gesture === "press") {
        if (session === "live") {
          void pause();
        } else if (session === "paused") {
          void start();
        }
      } else if (gesture === "doublePress") {
        void hudRef.current?.requestExit();
      }
    };
    exitHandlerRef.current = () => {
      void end();
    };
    foregroundHandlerRef.current = () => {
      if (session !== "live") {
        return;
      }
      // バックグラウンドから戻ると、マイクの取り込みが止まっていることがある。
      void hudRef.current
        ?.setMicrophone(true, micSourceRef.current)
        .catch(() => false);
      // 文字起こしの接続が切れていたら、待たずにつなぎ直す。予備の経路は音声処理を起こし直す。
      ensureGlassesConnected();
      void pcmBridgeRef.current?.resume().catch(() => undefined);
      void acquireWakeLock();
    };
  }, [
    acquireWakeLock,
    end,
    ensureGlassesConnected,
    excludeSelf,
    movePage,
    pause,
    session,
    start,
  ]);

  useEffect(() => {
    const handleVisibility = () => {
      diagnosticsRef.current?.log("visibility", {
        state: document.visibilityState,
      });
      if (document.visibilityState === "visible") {
        foregroundHandlerRef.current();
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () =>
      document.removeEventListener("visibilitychange", handleVisibility);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let connected: EvenHud | null = null;
    void (async () => {
      try {
        const hud = await EvenHud.connect();
        if (cancelled) {
          await hud?.dispose();
          return;
        }
        if (!hud) {
          setHostState("browser");
          return;
        }
        connected = hud;
        hud.onGesture((gesture) => gestureHandlerRef.current(gesture));
        hud.onLifecycle((event) => {
          diagnosticsRef.current?.log("lifecycle", { event });
          if (event === "exit") {
            exitHandlerRef.current();
          } else if (event === "foreground") {
            foregroundHandlerRef.current();
          }
        });
        hud.onAudio((audio) => {
          if (sessionRef.current !== "live") {
            return;
          }
          const isSelf = audio.speakerRole === "self";
          if (audio.speakerRole !== "unknown" && !speakerRoleSeenRef.current) {
            speakerRoleSeenRef.current = true;
            setSpeakerRoleSeen(true);
          }
          const frameSeconds = pcm16DurationSeconds(audio.pcm.length);
          const now = performance.now();
          const level = pcm16RmsLevel(audio.pcm);
          let speech = false;
          let own = false;
          try {
            // 本人が話しているかを、グラスの判定と声の大きさで見分ける。
            own =
              ownVoiceRef.current?.update(level, isSelf, frameSeconds) ?? false;
            levelRef.current = Math.max(levelRef.current * 0.7, level);
            speech =
              voiceRef.current?.update(level, frameSeconds, own) ?? false;
            if (speech) {
              ownVoiceRef.current?.observeSpeech(level, isSelf, own);
              // 読み上げの時計。本人の声を見分けられるときは、本人が話している分だけ進める。
              // 声が小さくて大きさでは見分けられない人は、グラスの判定が続いていれば進める。
              if (
                own ||
                !speakerRoleSeenRef.current ||
                ownVoiceRef.current?.selfLabelDominant()
              ) {
                speechSecondsRef.current += frameSeconds;
              }
            }
            const queue = audioQueueRef.current;
            queue.push({
              pcm: audio.pcm,
              level,
              isSelf,
              own,
              speech,
              frameSeconds,
            });
            if (own !== ownSpeakingRef.current) {
              ownSpeakingRef.current = own;
              // 話し手が替わったところで、送ったところまでを 1 つの発話として区切る。
              // まだ送っていない直前の音（話し始めの声）は、替わったあとの発話に入れる。
              cutUtteranceRef.current(now);
              for (const queued of queue) {
                queued.own = own;
              }
            }
            // 遅れのぶんを超えた古い音声から送る。音声は、だれの声でも 1 本にまとめて送る。
            let queuedSeconds = queue.reduce(
              (sum, queued) => sum + queued.frameSeconds,
              0,
            );
            while (
              queue.length > 0 &&
              queuedSeconds > ownOnsetLookbackSeconds + 1e-9
            ) {
              const next = queue.shift();
              if (!next) {
                break;
              }
              queuedSeconds -= next.frameSeconds;
              let playedUntilMs = now;
              if (transportRef.current === "socket") {
                appendAudioRef.current(next.pcm);
                const chunks = itemAudioRef.current;
                chunks.push(next.pcm);
                itemAudioBytesRef.current += next.pcm.length;
                while (
                  itemAudioBytesRef.current > maxRetryAudioBytes &&
                  chunks.length > 1
                ) {
                  itemAudioBytesRef.current -= chunks.shift()?.length ?? 0;
                }
              } else {
                const bridge = pcmBridgeRef.current;
                bridge?.push(next.pcm);
                playedUntilMs = now + (bridge?.pendingSeconds() ?? 0) * 1000;
              }
              if (next.speech) {
                const utterance = utteranceRef.current;
                utterance.speechFrames += 1;
                utterance.speechSeconds += next.frameSeconds;
                utterance.levelSum += next.level;
                if (next.isSelf) {
                  utterance.selfFrames += 1;
                }
                if (next.own) {
                  utterance.ownFrames += 1;
                }
              }
              committerRef.current?.onAudio(next.speech, playedUntilMs, now);
            }
          } catch {
            // 1 フレームの処理に失敗しても、次のフレームから続ける。
          }
          audioStatsRef.current?.frame(
            audio.speakerRole,
            audio.pcm.length,
            frameSeconds,
            level,
            speech,
            now,
            own,
          );
          // 確定の判断は、音声が届くたびに行う（裏に回るとタイマーが遅くなるため）。
          pollCommitsRef.current(now);
        });
        await hud.mount(
          buildHudFrame({
            phase: "idle",
            sessionSeconds: 0,
            answerSeconds: 0,
            questionCount: 0,
            turn: null,
            view: "script",
            memo: null,
            pageIndex: 0,
            message: null,
          }),
        );
        hudRef.current = hud;
        setHostState("glasses");
      } catch (caught) {
        if (!cancelled) {
          setHostError(toErrorMessage(caught, "グラスに接続できませんでした"));
          setHostState("browser");
        }
      }
    })();

    return () => {
      cancelled = true;
      hudRef.current = null;
      void connected?.dispose();
      void pcmBridgeRef.current?.close();
      pcmBridgeRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (hostState === "glasses") {
      hudRef.current?.render(frame);
    }
  }, [frame, hostState]);

  // 新しい質問が来たら、回答時間（話していた秒数）と読み上げ位置を最初から数え直す。
  // 読み上げ位置は、回答案が届いた時点（trackReading）でもう一度数え直す。
  useEffect(() => {
    speechSecondsRef.current = 0;
    prompterRef.current = createPrompterState(speechClock());
    prompterTurnRef.current = null;
    clearFinishTimer();
  }, [clearFinishTimer, latestTurnId, speechClock]);

  useEffect(() => {
    livePartialRef.current = livePartial;
    const current = activeItems.find(
      (item) => !item.final && item.createdAt >= lastCommitAtRef.current,
    );
    currentPartialRef.current = current?.text ?? "";
  }, [activeItems, livePartial]);

  // 読み上げ位置の追跡に使う最新の値。タイマーから読むので ref に置く。
  useEffect(() => {
    prompterInputRef.current = {
      turnId: finished ? null : latestTurnId,
      script: prompterScript,
      loading: hudTurn?.loading ?? false,
      spoken: [selfSpoken, interview.ownReadingText],
    };
  }, [
    finished,
    hudTurn?.loading,
    interview.ownReadingText,
    latestTurnId,
    prompterScript,
    selfSpoken,
  ]);

  useEffect(() => {
    if (session !== "live") {
      return;
    }
    const clockTimer = window.setInterval(() => {
      setSessionSeconds((current) => current + 1);
      setAnswerSeconds(Math.floor(speechSecondsRef.current));
    }, 1000);
    const levelTimer = window.setInterval(() => {
      setInputLevel(levelRef.current);
      levelRef.current *= 0.7;
      trackReading();
      // 音声が届かなくなっても、言い終わりの確定は送る。
      pollCommits(performance.now());
      tickCountRef.current += 1;
      if (tickCountRef.current % audioStatsEveryTicks === 0) {
        const stats = audioStatsRef.current;
        if (stats) {
          // 音声が届いていないときも、届いていないこと自体を残す。
          diagnosticsRef.current?.log("audio", {
            ...(stats.take() ?? { frames: 0 }),
            ...statusProbeRef.current(),
            speakerRoleSeen: speakerRoleSeenRef.current,
          });
        }
      }
    }, 250);
    return () => {
      window.clearInterval(clockTimer);
      window.clearInterval(levelTimer);
    };
  }, [pollCommits, session, trackReading]);

  useEffect(() => {
    return () => {
      void wakeLockRef.current?.release().catch(() => undefined);
      stopMediaStream(browserMicRef.current);
      if (finishTimerRef.current) {
        window.clearTimeout(finishTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    // ページを離れる前にマイクを閉じ、Even アプリ側の後片付けと競合させない。
    const handlePageHide = () => {
      void hudRef.current?.setMicrophone(false).catch(() => false);
    };
    window.addEventListener("pagehide", handlePageHide);
    return () => window.removeEventListener("pagehide", handlePageHide);
  }, []);

  function handleManualSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const question = manualQuestion.trim();
    if (!question) {
      return;
    }
    interview.submitManualQuestion(question);
    setManualQuestion("");
  }

  const isBusy = session === "starting";
  const hostLabel =
    hostState === "checking"
      ? "グラスを確認中…"
      : hostState === "glasses"
        ? "Even G2 に接続済み"
        : "グラス未接続（この端末のマイクで試せます）";
  const trackingLabel =
    view !== "script" || session !== "live"
      ? null
      : hostState !== "glasses"
        ? "この端末のマイクで聞き取った読み上げに合わせて、ページを送ります。"
        : "回答案を読み上げる声を認識して、読んだところまで自動で送ります。";
  const connectionLabel =
    session !== "live" || hostState !== "glasses"
      ? null
      : transcriptionStatus === "live"
        ? transport === "socket"
          ? "文字起こし: 聞き取り中"
          : "文字起こし: 聞き取り中（予備の経路。Even アプリを前面にしておいてください）"
        : transcriptionStatus === "error"
          ? "文字起こし: 接続できません"
          : transcriptionStatus === "reconnecting"
            ? "文字起こし: つなぎ直し中…（そのあいだの音声はためておき、つながったら送ります）"
            : "文字起こし: 接続中…";

  return (
    <section className="mx-auto grid w-full max-w-xl gap-3 px-4 py-5">
      <PageHeader title="面接（グラス）" dense />

      <div className={cardClassName}>
        <h2 className="text-sm font-semibold text-[#1d1d1f]">1. 準備</h2>
        <p className="mt-1 text-xs font-medium leading-5 text-[#6e6e73]">
          保存してある自分と会社にチェックを入れて、事前学習を押します。PC
          で登録したスロットも、同じアカウントならここに出ます。
        </p>
        {!interview.ready ? (
          <p className="mt-2 text-xs font-medium text-[#6e6e73]">
            自分スロットと会社スロットを読み込み中…
          </p>
        ) : (
          <div className="mt-3 grid gap-3 text-xs font-medium text-[#424245]">
            {!interview.storageConnected ? (
              <p className="rounded-xl bg-amber-50 p-3 font-semibold leading-5 text-amber-900">
                保存先に接続できず、スロットを読み込めていません。電波とログインの状態を
                確認してください。つながると自動で読み込みます（手元のサーバーで動かして
                いるときは、SUPABASE_SERVICE_ROLE_KEY も確認してください）。
              </p>
            ) : null}
            <fieldset className="grid gap-1.5">
              <legend className="mb-1.5 font-semibold text-[#1d1d1f]">
                自分（グラスをかける人。複数選べます）
              </legend>
              {interview.profiles.length === 0 ? (
                <p className="text-[#6e6e73]">まだ登録がありません。</p>
              ) : null}
              {interview.profiles.map((profile) => {
                const checked = interview.selectedProfileIds.includes(
                  profile.id,
                );
                return (
                  <label
                    key={profile.id}
                    className={cn(
                      optionClassName,
                      checked && optionOnClassName,
                    )}
                  >
                    <input
                      type="checkbox"
                      className="h-4 w-4"
                      checked={checked}
                      onChange={() => interview.toggleProfile(profile.id)}
                    />
                    <span className="flex-1">{profile.label}</span>
                  </label>
                );
              })}
            </fieldset>
            <fieldset className="grid gap-1.5">
              <legend className="mb-1.5 font-semibold text-[#1d1d1f]">
                会社（1 つ）
              </legend>
              {interview.companies.length === 0 ? (
                <p className="text-[#6e6e73]">まだ登録がありません。</p>
              ) : null}
              {interview.companies.map((company) => {
                const checked = activeCompany?.id === company.id;
                return (
                  <label
                    key={company.id}
                    className={cn(
                      optionClassName,
                      checked && optionOnClassName,
                    )}
                  >
                    <input
                      type="radio"
                      name="glasses-company"
                      className="h-4 w-4"
                      checked={checked}
                      onChange={() => interview.selectCompany(company.id)}
                    />
                    <span className="flex-1">
                      {company.companyName || company.label}
                    </span>
                    {interview.learnedCompanyIds.includes(company.id) ? (
                      <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-800">
                        学習済み
                      </span>
                    ) : null}
                  </label>
                );
              })}
            </fieldset>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className={primaryButtonClassName}
                disabled={!activeCompany || interview.learnState.loading}
                onClick={() => void interview.learnCompany()}
              >
                {interview.learnState.loading
                  ? "学習中…"
                  : learning
                    ? "学習し直す"
                    : "事前学習する"}
              </button>
              <span
                className={cn(
                  "rounded-full px-3 py-1 text-xs font-semibold",
                  learning
                    ? "bg-emerald-50 text-emerald-800"
                    : "bg-[#f5f5f7] text-[#6e6e73]",
                )}
              >
                {learning
                  ? `準備できました（${new Date(learning.learnedAt).toLocaleDateString("ja-JP")} に学習）`
                  : "未学習"}
              </span>
            </div>
            {interview.learnState.error ? (
              <p className="font-semibold text-red-600">
                {interview.learnState.error}
              </p>
            ) : null}
            {learning ? (
              <details className="rounded-xl bg-[#f5f5f7] p-3 leading-5">
                <summary className="cursor-pointer font-semibold text-[#1d1d1f]">
                  学習した内容を見る
                </summary>
                <p className="mt-2">{learning.brief}</p>
                {learning.keyPoints.length > 0 ? (
                  <ul className="mt-2 list-disc pl-4">
                    {learning.keyPoints.map((point, index) => (
                      <li key={`${learning.learnedAt}-${index}`}>{point}</li>
                    ))}
                  </ul>
                ) : null}
                {learning.caution ? (
                  <p className="mt-2 text-[#6e6e73]">
                    注意: {learning.caution}
                  </p>
                ) : null}
              </details>
            ) : (
              <p className="leading-5 text-[#6e6e73]">
                事前学習をすると、その会社の要点がグラスのカンペになり、回答案にも使われます。会社ごとに保存され、選び直すと呼び戻されます。未学習のままでも始められます。
              </p>
            )}
            <p className="leading-5 text-[#6e6e73]">
              スロットの登録と編集は
              <a
                className="text-[var(--accent-text)] underline"
                href="/profile"
              >
                自分
              </a>
              ・
              <a
                className="text-[var(--accent-text)] underline"
                href="/company"
              >
                会社
              </a>
              の画面で行います。会社を替えると、それまでの質問と回答案は消えます。
              {session === "idle" ? (
                <button
                  type="button"
                  className="ml-1 text-[var(--accent-text)] underline disabled:opacity-60"
                  disabled={refreshingStorage}
                  onClick={refreshStorage}
                >
                  {refreshingStorage ? "読み込み中…" : "最新を読み込む"}
                </button>
              ) : null}
            </p>
          </div>
        )}
      </div>

      <div className={cardClassName}>
        <h2 className="text-sm font-semibold text-[#1d1d1f]">2. 面接</h2>
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
          <span
            className={cn(
              "inline-block h-2.5 w-2.5 rounded-full",
              hostState === "glasses" ? "bg-emerald-500" : "bg-neutral-300",
            )}
            aria-hidden="true"
          />
          <p className="text-sm font-semibold text-[#1d1d1f]">{hostLabel}</p>
        </div>
        <p className="mt-1 text-xs font-medium leading-5 text-[#6e6e73]">
          模擬面接の練習用です。相手の同意がない録音や、実選考での隠れた利用は想定していません。
        </p>
        {hostError ? (
          <p className="mt-2 text-xs font-semibold text-red-600">{hostError}</p>
        ) : null}

        <div className="mt-3 flex flex-wrap gap-2">
          {session === "idle" ? (
            <button
              type="button"
              className={primaryButtonClassName}
              disabled={hostState === "checking" || !interview.ready}
              onClick={() => void start()}
            >
              開始
            </button>
          ) : null}
          {session === "live" || session === "starting" ? (
            <button
              type="button"
              className={secondaryButtonClassName}
              disabled={isBusy}
              onClick={() => void pause()}
            >
              一時停止
            </button>
          ) : null}
          {session === "paused" ? (
            <button
              type="button"
              className={primaryButtonClassName}
              onClick={() => void start()}
            >
              再開
            </button>
          ) : null}
          {session !== "idle" ? (
            <button
              type="button"
              className={secondaryButtonClassName}
              disabled={isBusy}
              onClick={() => void end()}
            >
              終了
            </button>
          ) : null}
        </div>
        {errorMessage ? (
          <p className="mt-2 text-xs font-semibold text-red-600">
            {errorMessage}
          </p>
        ) : null}
        {connectionLabel ? (
          <p className="mt-2 text-xs font-semibold leading-5 text-[#1d1d1f]">
            {connectionLabel}
          </p>
        ) : null}
        {trackingLabel ? (
          <p className="mt-2 text-xs font-medium leading-5 text-[#6e6e73]">
            {trackingLabel}
          </p>
        ) : null}

        {diagnostics ? (
          <p className="mt-2 rounded-xl bg-amber-50 px-3 py-2 text-xs font-semibold leading-5 text-amber-900">
            診断の記録が有効です。文字起こしの文面と所要時間を、サーバーの
            logs/glasses に保存しています（音声は保存しません）。
          </p>
        ) : null}

        <div className="mt-3 grid gap-2 text-xs font-medium text-[#424245]">
          {hostState === "glasses" ? (
            <label className="flex items-center gap-2">
              マイク
              <select
                className="rounded-lg bg-[#f5f5f7] px-2 py-1"
                value={micSource}
                disabled={session !== "idle"}
                onChange={(event) =>
                  setMicSource(event.target.value as GlassesMicSource)
                }
              >
                <option value="glasses">グラス（標準）</option>
                <option value="phone">スマホ（机に置いて使う）</option>
              </select>
            </label>
          ) : null}
          {hostState === "glasses" && micSource === "phone" ? (
            <p className="leading-5 text-[#6e6e73]">
              スマホのマイクでは、だれの声かの判定が届きません。自分の声も聞き取りに入りますが、質問かどうかは文の内容で判定します。
            </p>
          ) : null}
          <label className="flex items-center gap-2">
            グラスに出す回答案
            <select
              className="rounded-lg bg-[#f5f5f7] px-2 py-1"
              value={view}
              disabled={session !== "idle"}
              onChange={(event) => setView(event.target.value as HudView)}
            >
              <option value="script">全文（読んだ分だけ自動で送る）</option>
              <option value="points">要点 3 つだけ</option>
            </select>
          </label>
          {hostState === "glasses" && micSource === "glasses" ? (
            <>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={excludeSelf}
                  onChange={(event) => setExcludeSelf(event.target.checked)}
                />
                自分の声を質問の検知から外す
                {excludeSelf && session === "live" && !speakerRoleSeen
                  ? "（グラスの判定がまだ届いていません）"
                  : ""}
              </label>
              <p className="leading-5 text-[#6e6e73]">
                グラスの話者判定と声の大きさの両方で、かけている本人の声を見分けます。外すと、すべての発話を質問の検知に回し、回答案の読み上げは文の内容だけで見分けます。
              </p>
            </>
          ) : null}
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={questionCue}
              onChange={(event) => setQuestionCue(event.target.checked)}
            />
            話題の言い直しで質問を出す
          </label>
          <p className="leading-5 text-[#6e6e73]">
            質問を聞き取れなかったときは、「挫折、そうですね、」「そうですね、志望理由、」のように話題を口にすると、その話題の回答案を出します。「強み」「弱み」のような話題は、それだけ言っても出ます。
          </p>
          <label className="flex items-center gap-2">
            文字起こし
            <select
              className="rounded-lg bg-[#f5f5f7] px-2 py-1"
              value={transcriptionDelay}
              disabled={session !== "idle"}
              onChange={(event) =>
                setTranscriptionDelay(
                  event.target.value as RealtimeTranscriptionDelay,
                )
              }
            >
              <option value="low">標準（速い）</option>
              <option value="high">高精度（遅め）</option>
            </select>
          </label>
          <div className="flex items-center gap-2">
            入力レベル
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#f5f5f7]">
              <div
                className="h-full rounded-full bg-[var(--accent)]"
                style={{ width: `${Math.min(100, inputLevel * 400)}%` }}
              />
            </div>
          </div>
        </div>
      </div>

      <div className={cardClassName}>
        <HudPreview frame={frame} />
        <div className="mt-2 flex items-center justify-between gap-2">
          <button
            type="button"
            className={secondaryButtonClassName}
            disabled={frame.pageCount <= 1}
            onClick={() => movePage(-1)}
          >
            ▲ 前
          </button>
          <p className="text-xs font-medium text-[#6e6e73]">
            {frame.pageIndex + 1} / {frame.pageCount}
          </p>
          <button
            type="button"
            className={secondaryButtonClassName}
            disabled={frame.pageCount <= 1}
            onClick={() => movePage(1)}
          >
            ▼ 次
          </button>
        </div>
      </div>

      <form className={cardClassName} onSubmit={handleManualSubmit}>
        <label className="text-xs font-semibold text-[#1d1d1f]">
          質問を手で入れて試す
          <input
            className="mt-1.5 w-full rounded-xl bg-[#f5f5f7] px-3 py-2 text-sm font-medium"
            value={manualQuestion}
            placeholder="例: 学生時代に力を入れたことを教えてください"
            onChange={(event) => setManualQuestion(event.target.value)}
          />
        </label>
        <button
          type="submit"
          className={cn(secondaryButtonClassName, "mt-2")}
          disabled={!interview.ready || !manualQuestion.trim()}
        >
          回答案を作る
        </button>
      </form>

      {transcriptLines.length > 0 || session === "live" ? (
        <div className={cardClassName}>
          <h2 className="text-xs font-semibold text-[#1d1d1f]">文字起こし</h2>
          {transcriptLines.length === 0 ? (
            <p className="mt-1.5 text-xs font-medium leading-5 text-[#6e6e73]">
              まだ聞き取った声がありません。
            </p>
          ) : (
            <ul className="mt-1.5 grid gap-1 text-xs font-medium leading-5 text-[#424245]">
              {transcriptLines.map((item) => (
                <li
                  key={item.id}
                  className={item.final ? undefined : "text-[#6e6e73]"}
                >
                  {item.text}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      {interview.turns
        .slice()
        .reverse()
        .map((turn) => (
          <article key={turn.id} className={cardClassName}>
            <h2 className="text-sm font-semibold leading-6 text-[#1d1d1f]">
              Q. {glassesTurnQuestion(turn)}
            </h2>
            {turn.draft.talkingPoints?.length ? (
              <ol className="mt-2 list-decimal pl-5 text-xs font-medium leading-5 text-[#424245]">
                {turn.draft.talkingPoints.map((point, index) => (
                  <li key={`${turn.id}-${index}`}>{point}</li>
                ))}
              </ol>
            ) : null}
            {turn.draft.answer ? (
              <p className="mt-2 whitespace-pre-wrap text-sm font-medium leading-6 text-[#1d1d1f]">
                {formatHudEmphasis(turn.draft.answer)}
              </p>
            ) : null}
            {turn.loading ? (
              <p className="mt-2 text-xs font-medium text-[#6e6e73]">
                回答案を作成中…
              </p>
            ) : null}
            {turn.error ? (
              <p className="mt-2 text-xs font-semibold text-red-600">
                {turn.error}
              </p>
            ) : null}
            {turn.finalDraft ? (
              <button
                type="button"
                className={cn(secondaryButtonClassName, "mt-2")}
                disabled={turn.saved}
                onClick={() => interview.saveTurn(turn.id)}
              >
                {turn.saved ? "保存済み" : "履歴に保存"}
              </button>
            ) : null}
          </article>
        ))}
    </section>
  );
}
