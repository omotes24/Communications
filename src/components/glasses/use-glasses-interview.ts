"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  areSimilarTranscriptSubmitFingerprints,
  createTranscriptSubmitFingerprint,
  createTranscriptSubmitKey,
  extractLikelyInterviewQuestion,
  findRecentTranscriptSubmitFingerprint,
  isShortFollowUpQuestion,
  isSubmittableTranscript,
  looksCompleteInterviewQuestion,
  looksLikeInterviewQuestion,
  normalizeCommonTranscriptErrors,
  normalizeTranscriptForSubmit,
  remoteTranscriptDuplicateWindowMs,
  remoteTranscriptMinimumAutoSubmitGapMs,
  remoteTranscriptQuestionCueDelayMs,
} from "@/components/audio/transcript-auto-submit";
import {
  heardContextFor,
  mergeTranscriptItemsForReading,
} from "@/components/audio/transcript-items";
import type { TranscriptItem } from "@/components/audio/use-realtime-transcription";
import {
  buildConversationContext,
  mergeAnswerDraft,
} from "@/lib/answer/answer-stream";
import {
  questionCheckAccept,
  readQuestionCheck,
  type QuestionDecision,
} from "@/lib/api/question-check";
import { readSse } from "@/lib/api/read-sse";
import {
  answerDraftSchema,
  learnInterviewContextOutputSchema,
  type AnswerDraft,
  type CompanyProfile,
  type QuestionCategory,
  type UserProfile,
} from "@/lib/schemas/interview";
import { cleanHudText, formatHudEmphasis } from "@/lib/glasses/hud-text";
import {
  buildPrompterScript,
  matchSpokenPosition,
} from "@/lib/glasses/prompter";
import { buildCueQuestion, topicOverlap } from "@/lib/glasses/question-cue";
import { findCurrentLearning } from "@/lib/storage/browser-store";
import { useAppStorage } from "@/lib/storage/use-app-storage";

/**
 * remote-audio: 面接官の発話から検知した質問。manual: 手で入れた質問。
 * self-cue: 本人が「挫折、そうですね」のように話題を言い直して出した質問。
 */
export type GlassesTurnSource = "remote-audio" | "manual" | "self-cue";

/** 本人の言い直しを受け付けた結果。 */
export type QuestionCueResult =
  | "submitted"
  | "duplicate"
  | "cooldown"
  | "not-ready";

export type GlassesTurn = {
  id: string;
  source: GlassesTurnSource;
  question: string;
  classifiedQuestion: string | null;
  category: QuestionCategory;
  draft: Partial<AnswerDraft>;
  finalDraft: AnswerDraft | null;
  loading: boolean;
  error: string | null;
  saved: boolean;
  createdAt: number;
  /** 質問かどうかの判定を待っている間は true。画面にもグラスにも出さない。 */
  pending: boolean;
  /** 本人の言い直しから出した質問なら、その話題。 */
  cueTopic: string | null;
  /**
   * 質問を含む面接官の発話。質問を発話の途中から切り出したときだけ入る（回答案の生成に
   * 添えたもの）。
   */
  heardContext: string;
  /**
   * 回答案の生成が、発話から補って書いた質問文。heardContext があるときだけ入る。
   * 切り出した質問（「どういうところだと思いますか」）より、何を聞かれたかが分かる。
   */
  askedQuestion: string | null;
  /** 質問だと判定できていて、askedQuestion が届くのを待っている（まだ出していない）。 */
  awaitingAskedQuestion: boolean;
};

/** グラスと画面に出す質問文。発話から補った質問文があれば、それを出す。 */
export function glassesTurnQuestion(turn: GlassesTurn): string {
  return turn.askedQuestion ?? turn.classifiedQuestion ?? turn.question;
}

type AnswerContext = {
  ready: boolean;
  profile: UserProfile | null;
  profiles: UserProfile[];
  company: CompanyProfile | null;
  companies: CompanyProfile[];
  learningBrief: string;
};

type SsePayload =
  | { draft?: AnswerDraft }
  | Partial<AnswerDraft>
  | { error?: string; message?: string };

const remoteAnswerDuplicateWindowMs = 60_000;
/** 質問かどうかの判定がこの時間で返らなければ、質問として表示する。 */
const classifyGateTimeoutMs = 2500;
/**
 * 質問を発話の途中から切り出したときは、回答案の生成が発話から補って書く質問文を出す。
 * 質問だと判定できたあと、その質問文をこの時間まで待ってから出す（先に出してすぐ
 * 書き換えると、グラスの 1 行目が入れ替わって見える）。回答案の本文もほぼ同時に届くので、
 * 読み始められる時刻は変わらない。届かなければ、判定が整えた質問文で出す。
 */
const askedQuestionWaitMs = 600;
/** 自分の読み上げかどうかを確かめる、直近の発話の数。 */
const ownReadingCheckItems = 6;
/**
 * 言い直した話題が質問に入っているとみなす重なり（topicOverlap。話題の語がすべて入っている）。
 * 一部の語だけが重なる質問（「目標と前提」のあとの「その目標を達成するために、どういう
 * 取り組みを…」）は、別の質問として扱う。
 */
const cueCoveredOverlap = 1;
/** 同じ話題の質問がこの時間内に出ていれば、本人の言い直しで出し直さない。 */
const cueDuplicateWindowMs = 20_000;
/**
 * 言い直しで質問を出したあと、この時間は次の言い直しを受け付けない。続けて答え始めた
 * 「そうですね、〇〇と言いますか」を、別の話題の言い直しと取り違えないため。
 */
const cueCooldownMs = 10_000;
/** 質問の文に使う面接官の発話は、この時間内に聞き取れたものに限る。 */
const cueRemoteTextWindowMs = 25_000;
/**
 * 本人が言い直したあと、この時間は面接官の発話から質問を出さない。言い直した質問を
 * 面接官の声からも検知して、読み始めた回答案が入れ替わるのを防ぐ。
 */
const remoteAfterCueQuietMs = 8_000;
/** 言い直した話題と同じ質問を、面接官の声から出さない時間。 */
const remoteAfterCueWindowMs = 20_000;

/** http の LAN アドレスなど、crypto.randomUUID がない環境でも動く ID. */
export function createClientId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.getRandomValues === "function"
  ) {
    crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));
  return [
    hex.slice(0, 4).join(""),
    hex.slice(4, 6).join(""),
    hex.slice(6, 8).join(""),
    hex.slice(8, 10).join(""),
    hex.slice(10, 16).join(""),
  ].join("-");
}

const retryDelayMs = 700;

/**
 * JSON を POST する。通信の失敗と、混雑・サーバー側の一時的なエラー（429 / 5xx）は
 * 1 回だけやり直す。やり直しでは新しいリクエスト ID を使う。
 */
async function postJsonWithRetry(
  url: string,
  operationId: string,
  body: unknown,
  signal: AbortSignal | undefined,
  accept?: string,
): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(accept ? { Accept: accept } : {}),
          "x-operation-id": operationId,
          "x-request-id": createClientId(),
        },
        body: JSON.stringify(body),
        signal,
      });
      if (
        attempt === 0 &&
        (response.status === 429 || response.status >= 500)
      ) {
        await new Promise((resolve) =>
          window.setTimeout(resolve, retryDelayMs),
        );
        continue;
      }
      return response;
    } catch (caught) {
      const aborted =
        signal?.aborted ||
        (caught instanceof DOMException && caught.name === "AbortError");
      if (attempt > 0 || aborted) {
        throw caught;
      }
      await new Promise((resolve) => window.setTimeout(resolve, retryDelayMs));
    }
  }
}

/**
 * グラス用の面接セッション。
 * 文字起こし（相手の発話）から質問を拾い、質問判定 → 回答案の生成までを回す。
 * 画面を持たないこと以外は、Web の面接画面（AudioCapturePanel + AnswerWorkbench）と
 * 同じ判定関数・同じ API を同じ順で使う。
 */
export function useGlassesInterview({
  items,
  autoSubmit,
  answerFirst = false,
}: {
  items: TranscriptItem[];
  autoSubmit: boolean;
  /**
   * 回答本文を要点より先に書かせる。出てきた本文をそのまま読む表示（原稿表示）で使うと、
   * 本文の出始めが早くなる。
   */
  answerFirst?: boolean;
}) {
  const {
    ready,
    storage,
    cloudSyncEnabled,
    activeCompany,
    activeCompanies,
    activeProfile,
    activeProfiles,
    actions,
  } = useAppStorage();
  const [turns, setTurns] = useState<GlassesTurn[]>([]);
  const [learnState, setLearnState] = useState<{
    loading: boolean;
    error: string | null;
  }>({ loading: false, error: null });
  const turnsRef = useRef<GlassesTurn[]>([]);
  const contextRef = useRef<AnswerContext>({
    ready: false,
    profile: null,
    profiles: [],
    company: null,
    companies: [],
    learningBrief: "",
  });
  const controllersRef = useRef<Map<string, AbortController>>(new Map());
  const remoteQuestionKeysRef = useRef<Map<string, number>>(new Map());
  const submittedKeysRef = useRef<Set<string>>(new Set());
  const submittedFingerprintsRef = useRef<Map<string, number>>(new Map());
  const pendingSubmitTimerRef = useRef<number | null>(null);
  const lastAutoSubmittedAtRef = useRef(0);
  const latestCandidateRef = useRef<{
    id: string;
    text: string;
    heard: string;
  } | null>(null);
  const latestRemoteTextRef = useRef("");
  const resumeBaselineTextRef = useRef("");
  const answerFirstRef = useRef(answerFirst);
  useEffect(() => {
    answerFirstRef.current = answerFirst;
  }, [answerFirst]);

  const answerCompanies = useMemo(
    () => (activeCompany ? [activeCompany] : activeCompanies),
    [activeCompany, activeCompanies],
  );
  // 面接前学習は会社ごとに保存してあり、選んでいる会社のぶんだけを使う。学習のあとに
  // 会社スロットを書き換えていたら、古い内容の学習なので使わない。
  const learning = findCurrentLearning(storage, activeCompany, "ja");
  const learningBrief = learning?.brief ?? "";

  useEffect(() => {
    contextRef.current = {
      ready,
      profile: activeProfile,
      profiles: activeProfiles,
      company: activeCompany,
      companies: answerCompanies,
      learningBrief,
    };
  }, [
    activeCompany,
    activeProfile,
    activeProfiles,
    answerCompanies,
    learningBrief,
    ready,
  ]);

  const commitTurns = useCallback(
    (update: (current: GlassesTurn[]) => GlassesTurn[]) => {
      const next = update(turnsRef.current);
      turnsRef.current = next;
      setTurns(next);
    },
    [],
  );

  const updateTurn = useCallback(
    (
      turnId: string,
      updater: Partial<GlassesTurn> | ((turn: GlassesTurn) => GlassesTurn),
    ) => {
      commitTurns((current) =>
        current.map((turn) => {
          if (turn.id !== turnId) {
            return turn;
          }
          return typeof updater === "function"
            ? updater(turn)
            : { ...turn, ...updater };
        }),
      );
    },
    [commitTurns],
  );

  const hasSimilarRemoteTurn = useCallback(
    (candidateQuestion: string, ignoredTurnId?: string): boolean => {
      const candidate = createTranscriptSubmitFingerprint(candidateQuestion);
      if (!candidate) {
        return false;
      }
      return turnsRef.current.some((turn) => {
        if (turn.id === ignoredTurnId || turn.source !== "remote-audio") {
          return false;
        }
        return [
          turn.question,
          turn.classifiedQuestion,
          turn.draft.question,
          turn.finalDraft?.question,
        ]
          .filter((value): value is string => Boolean(value))
          .some((question) =>
            areSimilarTranscriptSubmitFingerprints(
              createTranscriptSubmitFingerprint(question),
              candidate,
            ),
          );
      });
    },
    [],
  );

  const runTurn = useCallback(
    async (
      rawQuestion: string,
      source: GlassesTurnSource,
      cueTopic: string | null = null,
      // 質問を含む面接官の発話。質問を発話の途中から切り出したときに、回答案の生成へ添える。
      heardContext = "",
    ): Promise<void> => {
      const context = contextRef.current;
      const question = normalizeCommonTranscriptErrors(rawQuestion).trim();
      if (!context.ready || !question) {
        return;
      }

      // 「具体的には？」のような短い深掘りは、同じ言い回しが何度も出る。
      // 過去の質問と似ているかどうかでは落とさず、直近の重複だけを見る。
      const followUp = isShortFollowUpQuestion(question);
      if (source === "remote-audio") {
        const now = Date.now();
        // 本人が言い直したばかりの質問を、面接官の声からもう一度出さない。
        const recentCue = turnsRef.current
          .slice()
          .reverse()
          .find(
            (turn) =>
              turn.source === "self-cue" &&
              now - turn.createdAt < remoteAfterCueWindowMs,
          );
        if (
          recentCue &&
          (now - recentCue.createdAt < remoteAfterCueQuietMs ||
            topicOverlap(recentCue.cueTopic ?? "", question) >=
              cueCoveredOverlap)
        ) {
          return;
        }
        const key = createTranscriptSubmitFingerprint(question);
        if (
          (!followUp && hasSimilarRemoteTurn(question)) ||
          findRecentTranscriptSubmitFingerprint(
            remoteQuestionKeysRef.current,
            key,
            now,
            remoteAnswerDuplicateWindowMs,
          )
        ) {
          return;
        }
        remoteQuestionKeysRef.current.set(key, now);
      }

      const turnId = createClientId();
      const operationId = createClientId();
      const controller = new AbortController();
      controllersRef.current.set(turnId, controller);
      const conversationContext = buildConversationContext(turnsRef.current);

      commitTurns((current) => [
        ...current,
        {
          id: turnId,
          source,
          question,
          classifiedQuestion: null,
          category: "other",
          draft: {},
          finalDraft: null,
          loading: true,
          error: null,
          saved: false,
          createdAt: Date.now(),
          // 聞き取った発話は、質問だと判定できるまで出さない。相づちなどを質問と取り違えて、
          // 読んでいる途中の回答案を差し替えてしまうのを防ぐ。
          pending: source === "remote-audio",
          cueTopic,
          heardContext,
          askedQuestion: null,
          awaitingAskedQuestion: false,
        },
      ]);

      // Web 版は生成が遅いとき、登録情報から組んだ仮の回答案を先に出す。グラスでは出さない。
      // 読み始めた文が途中で別の文に入れ替わると、読む人が迷うため。

      const discardTurn = () => {
        controller.abort();
        controllersRef.current.delete(turnId);
        commitTurns((current) => current.filter((turn) => turn.id !== turnId));
      };
      const revealTurn = (update: Partial<GlassesTurn> = {}) => {
        updateTurn(turnId, {
          ...update,
          pending: false,
          awaitingAskedQuestion: false,
        });
      };
      const isPending = () =>
        turnsRef.current.find((turn) => turn.id === turnId)?.pending ?? false;
      const gateTimer = window.setTimeout(revealTurn, classifyGateTimeoutMs);
      let askedQuestionTimer: number | null = null;
      /**
       * 質問だと判定できたターンを出す。発話から補った質問文がまだ届いていなければ、
       * 少しだけ待つ（届いたところで、回答案の受け取りの側が出す）。
       */
      const revealDecided = (classifiedQuestion: string) => {
        const turn = turnsRef.current.find((item) => item.id === turnId);
        if (
          turn?.pending &&
          turn.heardContext &&
          !turn.askedQuestion &&
          turn.loading
        ) {
          updateTurn(turnId, {
            classifiedQuestion,
            awaitingAskedQuestion: true,
          });
          askedQuestionTimer = window.setTimeout(
            revealTurn,
            askedQuestionWaitMs,
          );
          return;
        }
        revealTurn({ classifiedQuestion });
      };

      // 質問かどうかの判定は、回答案の生成と同時に走らせる。判定を待ってから生成を始めると、
      // そのぶん回答が遅れる。「質問ではない」と返ったら、生成を止めてこのターンを捨てる。
      // 判定は途中経過つきで受け取り、質問かどうかが分かった時点で出すか捨てるかを決める
      // （分類や理由が出終わるのを待たない）。
      const classify = async (): Promise<void> => {
        /** 出すか捨てるかを決める。捨てたら false。 */
        const decide = (decision: QuestionDecision): boolean => {
          const answerQuestion = decision.question || question;
          const fingerprint = createTranscriptSubmitFingerprint(answerQuestion);
          if (source === "remote-audio") {
            remoteQuestionKeysRef.current.set(fingerprint, Date.now());
            if (
              isPending() &&
              (!decision.isQuestion ||
                (!followUp && hasSimilarRemoteTurn(answerQuestion, turnId)))
            ) {
              discardTurn();
              return false;
            }
          }
          revealDecided(answerQuestion);
          return true;
        };
        try {
          const classifyResponse = await postJsonWithRetry(
            "/api/classify-question",
            operationId,
            {
              transcript: question,
              speaker: source === "remote-audio" ? "remote" : "manual",
              source: source === "self-cue" ? "manual" : source,
            },
            controller.signal,
            questionCheckAccept,
          );
          if (!classifyResponse.ok) {
            // 判定できないときは、質問として扱う。
            revealTurn();
            return;
          }
          let kept: boolean | null = null;
          const classification = await readQuestionCheck(
            classifyResponse,
            (decision) => {
              kept = decide(decision);
            },
          );
          if (kept === null) {
            // 判定が届かないまま終わったら、質問として扱う。
            revealTurn();
          } else if (kept && classification) {
            updateTurn(turnId, { category: classification.category });
          }
        } catch (caught) {
          if (
            !(caught instanceof DOMException && caught.name === "AbortError")
          ) {
            revealTurn();
          }
        } finally {
          window.clearTimeout(gateTimer);
        }
      };
      void classify();

      try {
        const answerResponse = await postJsonWithRetry(
          "/api/generate-answer",
          operationId,
          {
            question,
            category: "other",
            profile: context.profile,
            company: context.company,
            profiles: context.profiles,
            companies: context.companies,
            learningBrief: context.learningBrief,
            conversationContext,
            answerModelMode: "standard",
            answerLanguage: "ja",
            fermiEstimationMode: false,
            selfSlot: "",
            ...(answerFirstRef.current
              ? { draftOrder: "answer-first" as const }
              : {}),
            ...(heardContext ? { heardContext } : {}),
          },
          controller.signal,
        );
        if (!answerResponse.ok) {
          const data = (await answerResponse.json().catch(() => null)) as {
            error?: string;
          } | null;
          throw new Error(data?.error ?? "回答生成に失敗しました");
        }

        await readSse(answerResponse, (event, payload) => {
          const data = payload as SsePayload;
          if (event === "error" && "error" in data) {
            updateTurn(turnId, {
              error: data.error ?? "回答生成に失敗しました",
            });
          }
          if (event === "partial") {
            const partial = data as Partial<AnswerDraft>;
            // 質問文は回答案の最初の項目。次の項目（本文か要点）が出始めたら、書き終えている。
            const questionWritten =
              Boolean(partial.answer) ||
              (partial.talkingPoints?.length ?? 0) > 0;
            updateTurn(turnId, (turn) => {
              const written = Boolean(turn.heardContext) && questionWritten;
              return {
                ...turn,
                draft: mergeAnswerDraft(turn.draft, partial),
                askedQuestion:
                  turn.askedQuestion ??
                  (written ? partial.question?.trim() || null : null),
                // 質問だと判定済みで、この質問文を待っていた。届いたので出す。
                ...(turn.awaitingAskedQuestion && written
                  ? { pending: false, awaitingAskedQuestion: false }
                  : {}),
              };
            });
          }
          if (event === "done" && "draft" in data && data.draft) {
            const parsed = answerDraftSchema.parse(data.draft);
            updateTurn(turnId, (turn) => ({
              ...turn,
              finalDraft: parsed,
              draft: parsed,
              askedQuestion:
                turn.askedQuestion ??
                (turn.heardContext ? parsed.question.trim() || null : null),
              ...(turn.awaitingAskedQuestion
                ? { pending: false, awaitingAskedQuestion: false }
                : {}),
            }));
          }
        });
      } catch (caught) {
        if (caught instanceof DOMException && caught.name === "AbortError") {
          return;
        }
        updateTurn(turnId, {
          error:
            caught instanceof Error ? caught.message : "処理に失敗しました",
        });
      } finally {
        controllersRef.current.delete(turnId);
        if (askedQuestionTimer !== null) {
          window.clearTimeout(askedQuestionTimer);
        }
        // 回答案の受け取りが終わった。補った質問文を待っていたターンは、ここで出す。
        updateTurn(turnId, (turn) => ({
          ...turn,
          loading: false,
          ...(turn.awaitingAskedQuestion
            ? { pending: false, awaitingAskedQuestion: false }
            : {}),
        }));
      }
    },
    [commitTurns, hasSimilarRemoteTurn, updateTurn],
  );

  const clearPendingSubmitTimer = useCallback(() => {
    if (pendingSubmitTimerRef.current) {
      window.clearTimeout(pendingSubmitTimerRef.current);
      pendingSubmitTimerRef.current = null;
    }
  }, []);

  const readingItems = useMemo(
    () => mergeTranscriptItemsForReading(items),
    [items],
  );

  // 回答案を読み上げる自分の声が、相手側の文字起こしに混ざることがある（グラスから話者の
  // 判定が届かないときや、グラスなしでこの端末のマイクを使うとき）。出している回答案と
  // 文が合う発話は自分の読み上げとみなし、質問の検知から外して、読み上げ位置の追跡へ回す。
  // 判定待ちのターンは、まだ無いものとして扱う。
  const visibleTurns = useMemo(
    () => turns.filter((turn) => !turn.pending),
    [turns],
  );
  const latestAnswer =
    visibleTurns.length > 0
      ? (visibleTurns[visibleTurns.length - 1].draft.answer ?? "")
      : "";
  const answerScript = useMemo(
    () =>
      latestAnswer
        ? buildPrompterScript([cleanHudText(formatHudEmphasis(latestAnswer))])
        : null,
    [latestAnswer],
  );
  const { heardItems, ownReadingText } = useMemo(() => {
    if (!answerScript) {
      return { heardItems: readingItems, ownReadingText: "" };
    }
    const recentFrom = Math.max(0, readingItems.length - ownReadingCheckItems);
    const heard: TranscriptItem[] = [];
    const own: string[] = [];
    readingItems.forEach((item, index) => {
      if (
        index >= recentFrom &&
        item.source === "remote" &&
        matchSpokenPosition(
          answerScript,
          item.text,
          0,
          Number.POSITIVE_INFINITY,
        ) !== null
      ) {
        own.push(item.text);
      } else {
        heard.push(item);
      }
    });
    return { heardItems: heard, ownReadingText: own.join("") };
  }, [answerScript, readingItems]);

  const submitRemoteTranscript = useCallback(
    (id: string, text: string, enforceGap: boolean, heard = "") => {
      const normalized = normalizeTranscriptForSubmit(text);
      if (!isSubmittableTranscript(normalized)) {
        return;
      }
      const now = Date.now();
      const fingerprint = createTranscriptSubmitFingerprint(normalized);
      if (
        findRecentTranscriptSubmitFingerprint(
          submittedFingerprintsRef.current,
          fingerprint,
          now,
          remoteTranscriptDuplicateWindowMs,
        )
      ) {
        return;
      }
      const submitKey = createTranscriptSubmitKey(id, normalized);
      if (submittedKeysRef.current.has(submitKey)) {
        return;
      }
      if (
        enforceGap &&
        now - lastAutoSubmittedAtRef.current <
          remoteTranscriptMinimumAutoSubmitGapMs
      ) {
        return;
      }
      submittedKeysRef.current.add(submitKey);
      submittedFingerprintsRef.current.set(fingerprint, now);
      lastAutoSubmittedAtRef.current = now;
      resumeBaselineTextRef.current = latestRemoteTextRef.current || normalized;
      void runTurn(normalized, "remote-audio", null, heard);
    },
    [runTurn],
  );

  // 相手の発話から「質問として完結した文」を拾って自動送信する。
  // 判定の流れは AudioCapturePanel の自動送信と同じ。
  useEffect(() => {
    const latestRemoteItem = heardItems
      .slice()
      .reverse()
      .find((item) => item.source === "remote" && item.text.trim());
    latestRemoteTextRef.current = latestRemoteItem
      ? normalizeTranscriptForSubmit(latestRemoteItem.text)
      : "";

    if (!autoSubmit) {
      return;
    }
    const candidateItem = heardItems
      .slice()
      .reverse()
      .find(
        (item) =>
          item.source === "remote" && isSubmittableTranscript(item.text),
      );
    if (!candidateItem) {
      return;
    }

    const fullText = normalizeTranscriptForSubmit(candidateItem.text);
    const baseline = resumeBaselineTextRef.current;
    const freshText =
      baseline && fullText.startsWith(baseline)
        ? normalizeTranscriptForSubmit(fullText.slice(baseline.length))
        : fullText;
    const question = extractLikelyInterviewQuestion(freshText);
    if (!isSubmittableTranscript(question)) {
      return;
    }
    const complete = looksCompleteInterviewQuestion(question);
    if (
      !looksLikeInterviewQuestion(question) ||
      (!candidateItem.final && !complete)
    ) {
      return;
    }
    // 質問は発話の途中から切り出すことがある。何について聞かれているかを回答案の生成が
    // 取り違えないよう、質問を含む発話を添える。
    const heard = heardContextFor(candidateItem, items, question);
    latestCandidateRef.current = {
      id: candidateItem.id,
      text: question,
      heard,
    };

    if (candidateItem.final) {
      if (!complete) {
        return;
      }
      clearPendingSubmitTimer();
      submitRemoteTranscript(candidateItem.id, question, false, heard);
      return;
    }

    if (complete && !pendingSubmitTimerRef.current) {
      const remainingGapMs =
        remoteTranscriptMinimumAutoSubmitGapMs -
        (Date.now() - lastAutoSubmittedAtRef.current);
      pendingSubmitTimerRef.current = window.setTimeout(
        () => {
          pendingSubmitTimerRef.current = null;
          const candidate = latestCandidateRef.current;
          if (candidate) {
            submitRemoteTranscript(
              candidate.id,
              candidate.text,
              true,
              candidate.heard,
            );
          }
        },
        Math.max(remoteTranscriptQuestionCueDelayMs, remainingGapMs),
      );
    }
  }, [
    autoSubmit,
    clearPendingSubmitTimer,
    heardItems,
    items,
    submitRemoteTranscript,
  ]);

  useEffect(() => {
    const controllers = controllersRef.current;
    return () => {
      clearPendingSubmitTimer();
      controllers.forEach((controller) => controller.abort());
      controllers.clear();
    };
  }, [clearPendingSubmitTimer]);

  /** 選んでいる自分スロットと会社スロットから、その会社用の面接前学習を作って保存する。 */
  const learnCompany = useCallback(async () => {
    const {
      ready: contextReady,
      profile,
      profiles,
      company,
    } = contextRef.current;
    if (!contextReady || !company) {
      return;
    }
    // 学習の API が受け取る自分スロットは 1 つ。2 つ目以降は要約を追加メモとして渡す。
    const selfInfo =
      profiles.length > 1
        ? profiles
            .map((item) => `【${item.label}】${item.careerSummary}`)
            .join("\n")
        : (profile?.careerSummary ?? "");
    setLearnState({ loading: true, error: null });
    try {
      const response = await postJsonWithRetry(
        "/api/learn-interview-context",
        createClientId(),
        {
          profile,
          company,
          selfInfo,
          desiredCourse: company.targetRole,
          additionalNotes: company.interviewFocus,
          learningLanguage: "ja",
        },
        undefined,
      );
      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw new Error(data?.error ?? "面接前学習に失敗しました");
      }
      const data = learnInterviewContextOutputSchema.parse(
        await response.json(),
      );
      actions.saveLearning({
        ...data,
        learnedAt: new Date().toISOString(),
        companyId: company.id,
        language: "ja",
      });
      setLearnState({ loading: false, error: null });
    } catch (caught) {
      setLearnState({
        loading: false,
        error:
          caught instanceof Error ? caught.message : "面接前学習に失敗しました",
      });
    }
  }, [actions]);

  /** 会社を替えたら別の面接として扱い、それまでの質問と回答案は引き継がない。 */
  const selectCompany = useCallback(
    (companyId: string) => {
      if (companyId === contextRef.current.company?.id) {
        return;
      }
      controllersRef.current.forEach((controller) => controller.abort());
      controllersRef.current.clear();
      remoteQuestionKeysRef.current.clear();
      commitTurns(() => []);
      actions.setActiveCompany(companyId);
    },
    [actions, commitTurns],
  );

  /** 自分スロットのチェックを入れ外しする。最後の 1 つは外せない。 */
  const toggleProfile = useCallback(
    (profileId: string) => {
      const selected = contextRef.current.profiles.map((item) => item.id);
      const next = selected.includes(profileId)
        ? selected.filter((id) => id !== profileId)
        : [...selected, profileId];
      if (next.length > 0) {
        actions.setSelectedProfiles(next);
      }
    },
    [actions],
  );

  const submitManualQuestion = useCallback(
    (question: string) => {
      void runTurn(question, "manual");
    },
    [runTurn],
  );

  /**
   * 本人が「挫折、そうですね」のように言い直した話題から、質問を出す。面接官の発話を
   * 聞き取れていて話題と合えばその文を、なければ話題の定番の質問を使う。
   */
  const submitQuestionCue = useCallback(
    (topic: string): QuestionCueResult => {
      if (!contextRef.current.ready) {
        return "not-ready";
      }
      const now = Date.now();
      // 話題の語がすべて入っている質問なら、同じ話題とみなす。一部しか入っていない
      // （聞き違えた「その前提に含めて…」に「目標と前提」と言い直した）なら、言い直しを優先する。
      const sameTopic = (turn: GlassesTurn) =>
        [
          turn.cueTopic,
          turn.question,
          turn.classifiedQuestion,
          // 発話から補った質問文（「社会人と学生の違いについて」）。発話そのもの
          // （heardContext）は長く、話題の字がたまたま入りやすいので、ここでは比べない。
          turn.askedQuestion,
        ].some(
          (text) =>
            Boolean(text) &&
            topicOverlap(topic, text ?? "") >= cueCoveredOverlap,
        );
      const recentTurns = turnsRef.current.filter(
        (turn) => now - turn.createdAt < cueDuplicateWindowMs,
      );
      // 同じ話題の質問がもう出ている（画面に出ているいちばん新しい質問か、判定待ちの質問）。
      const latestTurn = turnsRef.current.at(-1);
      if (
        (latestTurn && sameTopic(latestTurn)) ||
        recentTurns.some((turn) => turn.pending && sameTopic(turn))
      ) {
        return "duplicate";
      }
      if (
        recentTurns.some(
          (turn) =>
            turn.source === "self-cue" && now - turn.createdAt < cueCooldownMs,
        )
      ) {
        return "cooldown";
      }
      // 面接官の声から拾って判定を待っている別の話題の質問は、言い直しを優先して捨てる。
      const stale = recentTurns.filter(
        (turn) => turn.source === "remote-audio" && turn.pending,
      );
      if (stale.length > 0) {
        for (const turn of stale) {
          controllersRef.current.get(turn.id)?.abort();
          controllersRef.current.delete(turn.id);
        }
        commitTurns((current) =>
          current.filter((turn) => !stale.some((item) => item.id === turn.id)),
        );
      }
      // 前の質問より後に聞き取れた、面接官の発話。
      const lastTurnAt = turnsRef.current.at(-1)?.createdAt ?? 0;
      const heard = heardItems
        .slice()
        .reverse()
        .find(
          (item) =>
            item.source === "remote" &&
            item.final &&
            item.text.trim() &&
            item.createdAt > lastTurnAt &&
            now - item.createdAt < cueRemoteTextWindowMs,
        );
      const question = buildCueQuestion(
        topic,
        heard ? normalizeTranscriptForSubmit(heard.text) : "",
      );
      void runTurn(question, "self-cue", topic);
      return "submitted";
    },
    [commitTurns, heardItems, runTurn],
  );

  const saveTurn = useCallback(
    (turnId: string) => {
      const turn = turnsRef.current.find((item) => item.id === turnId);
      if (!turn?.finalDraft || turn.saved) {
        return;
      }
      actions.saveSession({
        id: createClientId(),
        mode: "practice",
        question: turn.finalDraft.question,
        answer: turn.finalDraft.answer,
        talkingPoints: turn.finalDraft.talkingPoints,
        evidenceUsed: turn.finalDraft.evidenceUsed,
        createdAt: new Date().toISOString(),
      });
      updateTurn(turnId, { saved: true });
    },
    [actions, updateTurn],
  );

  const latestRemoteText = useMemo(() => {
    const latest = heardItems
      .slice()
      .reverse()
      .find((item) => item.source === "remote" && item.text.trim());
    return latest ? normalizeTranscriptForSubmit(latest.text) : "";
  }, [heardItems]);

  return {
    ready,
    turns: visibleTurns,
    latestTurn:
      visibleTurns.length > 0 ? visibleTurns[visibleTurns.length - 1] : null,
    latestRemoteText,
    /** 相手側の文字起こしに混ざっていた、回答案を読み上げる自分の声。 */
    ownReadingText,
    /** false のときは保存先に接続できておらず、スロットを読めていない。 */
    storageConnected: cloudSyncEnabled,
    /** PC など、ほかの端末で変えたスロットをいま読み直す。 */
    refreshStorage: actions.refresh,
    profiles: storage.profiles,
    companies: storage.companies,
    selectedProfileIds: activeProfiles.map((profile) => profile.id),
    /** 面接前学習を済ませてある会社スロット。 */
    learnedCompanyIds: storage.companies
      .filter((company) => findCurrentLearning(storage, company, "ja"))
      .map((company) => company.id),
    activeCompany,
    companyName: activeCompany?.companyName || activeCompany?.label || "",
    learning,
    learnState,
    learnCompany,
    selectCompany,
    toggleProfile,
    submitManualQuestion,
    submitQuestionCue,
    saveTurn,
  };
}
