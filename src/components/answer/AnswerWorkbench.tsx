"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import {
  AlertTriangle,
  Brain,
  RotateCw,
  Save,
  Send,
  Square,
} from "lucide-react";

import { FormField, textareaClassName } from "@/components/forms/FormField";
import {
  buildConversationContext,
  mergeAnswerDraft,
} from "@/lib/answer/answer-stream";
import {
  buildQuickAnswerDraft,
  quickDraftDelayMs,
} from "@/lib/answer/quick-draft";
import {
  questionCheckAccept,
  readQuestionCheck,
  type QuestionDecision,
} from "@/lib/api/question-check";
import { readSse } from "@/lib/api/read-sse";
import {
  answerDraftSchema,
  type AnswerDraft,
  type AnswerLanguage,
  type AnswerModelMode,
  type QuestionCategory,
  type QuestionClassification,
} from "@/lib/schemas/interview";
import { findCurrentLearning } from "@/lib/storage/browser-store";
import { useAppStorage } from "@/lib/storage/use-app-storage";
import {
  areSimilarTranscriptSubmitFingerprints,
  createTranscriptSubmitFingerprint,
  findRecentTranscriptSubmitFingerprint,
  normalizeCommonTranscriptErrors,
} from "@/components/audio/transcript-auto-submit";
import { cn } from "@/lib/utils";

type SsePayload =
  | { draft?: AnswerDraft; length?: { count: number; inRange: boolean } }
  | Partial<AnswerDraft>
  | { error?: string; message?: string };

type AnswerWorkbenchProps = {
  mode: "support" | "practice";
  initialQuestion?: string;
  /**
   * initialQuestion を含む面接官の発話。質問を発話の途中から切り出したときに、
   * 回答案の生成へ添える（聞き取った質問のときだけ渡される）。
   */
  initialHeardContext?: string;
  autoSource?: "manual" | "remote-audio" | "practice";
  autoGenerate?: boolean;
  autoRunId?: string;
  transcriptPanel?: ReactNode;
  answerLanguage?: AnswerLanguage;
  tone?: "light" | "dark";
  compact?: boolean;
};

type AnswerSource = NonNullable<AnswerWorkbenchProps["autoSource"]>;

const publicAiProvider =
  process.env.NEXT_PUBLIC_AI_PROVIDER === "groq" ? "groq" : "openai";

const answerModelOptions: Array<{
  mode: AnswerModelMode;
  label: string;
  description: string;
}> =
  publicAiProvider === "groq"
    ? [
        { mode: "standard", label: "Groq 20B", description: "高速" },
        { mode: "fermi", label: "Groq 120B", description: "高精度" },
      ]
    : [
        { mode: "standard", label: "6 Luna", description: "高速" },
        { mode: "fermi", label: "6.1 Terra", description: "高精度" },
      ];

const remoteAnswerDuplicateWindowMs = 60_000;

type AnswerTurn = {
  id: string;
  source: AnswerSource;
  answerModelMode: AnswerModelMode;
  answerLengthTarget: number | null;
  fermiEstimationMode: boolean;
  profileSlotLabels: string[];
  companySlotLabels: string[];
  selfSlotSnapshot: string;
  question: string;
  /** 質問を含む面接官の発話（聞き取った質問のとき）。出し直すときにも添える。 */
  heardContext: string;
  classification: QuestionClassification | null;
  category: QuestionCategory;
  draft: Partial<AnswerDraft>;
  finalDraft: AnswerDraft | null;
  loading: boolean;
  error: string | null;
  warning: string | null;
  saved: boolean;
  createdAt: string;
};

/**
 * 画面に出す質問文。質問を発話の途中から切り出したとき（heardContext があるとき）は、
 * 回答案の生成が発話から補って書いた質問文を出す（「どういうところだと思いますか」より、
 * 何を聞かれたかが分かる）。本文が出始めるまでは書きかけなので、聞き取った文のまま出す。
 */
function turnDisplayQuestion(turn: AnswerTurn): string {
  if (!turn.heardContext) {
    return turn.question;
  }
  const written =
    turn.finalDraft?.question ??
    (turn.draft.answer ? turn.draft.question : undefined);
  return written?.trim() || turn.question;
}

function renderEmphasizedText(text: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, index) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return (
        <strong key={`${part}-${index}`} className="font-extrabold">
          {part.slice(2, -2)}
        </strong>
      );
    }
    return part;
  });
}

export function AnswerWorkbench({
  mode,
  initialQuestion = "",
  initialHeardContext = "",
  autoSource = "manual",
  autoGenerate = false,
  autoRunId,
  transcriptPanel,
  answerLanguage = "ja",
  tone = "light",
  compact = false,
}: AnswerWorkbenchProps) {
  const {
    ready,
    storage,
    activeCompany,
    activeCompanies,
    activeProfile,
    activeProfiles,
    actions,
  } = useAppStorage();
  const [question, setQuestion] = useState(initialQuestion);
  const [turns, setTurns] = useState<AnswerTurn[]>([]);
  const [answerModelMode, setAnswerModelMode] =
    useState<AnswerModelMode>("standard");
  const [answerLengthTarget, setAnswerLengthTarget] = useState(450);
  const [fermiEstimationMode, setFermiEstimationMode] = useState(false);
  const [selfSlot, setSelfSlot] = useState("");
  const [manualNotice, setManualNotice] = useState<string | null>(null);
  const lastAutoRunRef = useRef<string | null>(null);
  const remoteQuestionKeysRef = useRef<Map<string, number>>(new Map());
  const turnsRef = useRef<AnswerTurn[]>([]);
  const answerChatRef = useRef<HTMLElement | null>(null);
  const quickDraftTimersRef = useRef<Map<string, number>>(new Map());
  const controllersRef = useRef<Map<string, AbortController>>(new Map());
  const isDark = tone === "dark";
  const answerCompanies = useMemo(
    () => (activeCompany ? [activeCompany] : activeCompanies),
    [activeCompany, activeCompanies],
  );

  // いま選んでいる会社の、いまの内容から作った面接前学習だけを使う。
  const activeLearningBrief =
    findCurrentLearning(storage, activeCompany, answerLanguage)?.brief ?? "";

  const updateTurn = useCallback(
    (
      turnId: string,
      updater: Partial<AnswerTurn> | ((turn: AnswerTurn) => AnswerTurn),
    ) => {
      setTurns((current) => {
        const nextTurns = current.map((turn) => {
          if (turn.id !== turnId) {
            return turn;
          }
          return typeof updater === "function"
            ? updater(turn)
            : { ...turn, ...updater };
        });
        turnsRef.current = nextTurns;
        return nextTurns;
      });
    },
    [],
  );

  useEffect(() => {
    turnsRef.current = turns;
  }, [turns]);

  const hasSimilarRemoteQuestionTurn = useCallback(
    (candidateQuestion: string, ignoredTurnId?: string): boolean => {
      const candidateFingerprint =
        createTranscriptSubmitFingerprint(candidateQuestion);
      if (!candidateFingerprint) {
        return false;
      }

      return turnsRef.current.some((turn) => {
        if (turn.id === ignoredTurnId || turn.source !== "remote-audio") {
          return false;
        }
        const turnQuestions = [
          turn.question,
          turn.classification?.question,
          turn.draft.question,
          turn.finalDraft?.question,
        ].filter((value): value is string => Boolean(value));

        return turnQuestions.some((turnQuestion) =>
          areSimilarTranscriptSubmitFingerprints(
            createTranscriptSubmitFingerprint(turnQuestion),
            candidateFingerprint,
          ),
        );
      });
    },
    [],
  );

  const clearQuickDraftTimer = useCallback((turnId: string) => {
    const timer = quickDraftTimersRef.current.get(turnId);
    if (timer) {
      window.clearTimeout(timer);
      quickDraftTimersRef.current.delete(turnId);
    }
  }, []);

  useEffect(() => {
    const quickDraftTimers = quickDraftTimersRef.current;
    const controllers = controllersRef.current;
    return () => {
      quickDraftTimers.forEach((timer) => window.clearTimeout(timer));
      quickDraftTimers.clear();
      controllers.forEach((controller) => controller.abort());
      controllers.clear();
    };
  }, []);

  const classifyAndGenerate = useCallback(
    async (
      nextQuestion = question,
      source: AnswerSource = autoSource,
      requestedTurnId?: string,
      heardContext = "",
    ) => {
      const normalizedQuestion =
        normalizeCommonTranscriptErrors(nextQuestion).trim();
      setManualNotice(null);

      if (!ready) {
        setManualNotice("保存済みのプロフィールと会社情報を読み込み中です。");
        return;
      }
      if (!normalizedQuestion) {
        setManualNotice("質問を入力してください。");
        return;
      }

      if (source === "remote-audio") {
        const now = Date.now();
        const remoteQuestionKey =
          createTranscriptSubmitFingerprint(normalizedQuestion);
        if (
          hasSimilarRemoteQuestionTurn(normalizedQuestion) ||
          findRecentTranscriptSubmitFingerprint(
            remoteQuestionKeysRef.current,
            remoteQuestionKey,
            now,
            remoteAnswerDuplicateWindowMs,
          )
        ) {
          return;
        }
        remoteQuestionKeysRef.current.set(remoteQuestionKey, now);
      }

      const turnId = requestedTurnId ?? crypto.randomUUID();
      const controller = new AbortController();
      controllersRef.current.set(turnId, controller);
      let hasGeneratedContent = false;
      let turnCategory: QuestionCategory = "other";
      const conversationContext = buildConversationContext(turns);
      const selfSlotSnapshot = selfSlot.trim();
      const profileSlotLabels = activeProfiles.map((profile) => profile.label);
      const companySlotLabels = answerCompanies.map(
        (company) => company.companyName || company.label,
      );
      const lengthTarget =
        answerModelMode === "fermi" ? answerLengthTarget : null;
      const fermiModeSnapshot = fermiEstimationMode;
      const operationId = crypto.randomUUID();

      setTurns((current) => {
        const nextTurns = [
          ...current,
          {
            id: turnId,
            source,
            answerModelMode,
            answerLengthTarget: lengthTarget,
            fermiEstimationMode: fermiModeSnapshot,
            profileSlotLabels,
            companySlotLabels,
            selfSlotSnapshot,
            question: normalizedQuestion,
            heardContext,
            classification: null,
            category: turnCategory,
            draft: {},
            finalDraft: null,
            loading: true,
            error: null,
            warning: null,
            saved: false,
            createdAt: new Date().toISOString(),
          },
        ];
        turnsRef.current = nextTurns;
        return nextTurns;
      });

      const quickDraftTimer = window.setTimeout(() => {
        quickDraftTimersRef.current.delete(turnId);
        if (controller.signal.aborted || hasGeneratedContent) {
          return;
        }
        if (answerLanguage === "ja") {
          updateTurn(turnId, (turn) => ({
            ...turn,
            draft: buildQuickAnswerDraft({
              question: normalizedQuestion,
              category: turnCategory,
              profile: activeProfile,
              company: activeCompany,
              learningBrief: activeLearningBrief,
              conversationContext,
            }),
            warning: null,
          }));
        }
      }, quickDraftDelayMs);
      quickDraftTimersRef.current.set(turnId, quickDraftTimer);

      /** 質問判定を受け取る。途中経過つきで返ってきたら、質問の文が分かった時点で onDecision を呼ぶ。 */
      const requestClassification = async (
        onDecision: (decision: QuestionDecision) => void,
      ): Promise<QuestionClassification | null> => {
        const classifyResponse = await fetch("/api/classify-question", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: questionCheckAccept,
            "x-operation-id": operationId,
            "x-request-id": crypto.randomUUID(),
          },
          body: JSON.stringify({
            transcript: normalizedQuestion,
            speaker: source === "remote-audio" ? "remote" : "manual",
            source,
          }),
          signal: controller.signal,
        });
        if (!classifyResponse.ok) {
          throw new Error("質問判定に失敗しました");
        }
        return readQuestionCheck(classifyResponse, onDecision);
      };

      /** このターンを捨てる（回答案の生成も止める）。 */
      const discardTurn = () => {
        clearQuickDraftTimer(turnId);
        controller.abort();
        controllersRef.current.delete(turnId);
        setTurns((current) => {
          const nextTurns = current.filter((turn) => turn.id !== turnId);
          turnsRef.current = nextTurns;
          return nextTurns;
        });
      };

      /**
       * 聞き取った発話が質問ではなかったら（面接官の自己紹介や相づちを、質問の形をした文として
       * 拾ったとき）、このターンを捨てる。捨てたら true。手で入れた質問は捨てない。
       */
      const discardIfNotQuestion = (decision: QuestionDecision): boolean => {
        if (source !== "remote-audio" || decision.isQuestion) {
          return false;
        }
        discardTurn();
        return true;
      };

      /**
       * 聞き取った質問が、すでに出ている質問と同じなら、このターンを捨てる。捨てたら true。
       */
      const discardIfDuplicate = (answerQuestion: string): boolean => {
        if (source !== "remote-audio") {
          return false;
        }
        const duplicate = hasSimilarRemoteQuestionTurn(answerQuestion, turnId);
        remoteQuestionKeysRef.current.set(
          createTranscriptSubmitFingerprint(answerQuestion),
          Date.now(),
        );
        if (!duplicate) {
          return false;
        }
        discardTurn();
        return true;
      };

      const requestAnswer = async (
        answerQuestion: string,
        category: QuestionCategory,
      ): Promise<void> => {
        const answerResponse = await fetch("/api/generate-answer", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-operation-id": operationId,
            "x-request-id": crypto.randomUUID(),
          },
          body: JSON.stringify({
            question: answerQuestion,
            category,
            profile: activeProfile,
            company: activeCompany,
            profiles: activeProfiles,
            companies: answerCompanies,
            learningBrief: activeLearningBrief,
            conversationContext,
            answerModelMode,
            answerLanguage,
            fermiEstimationMode: fermiModeSnapshot,
            selfSlot: selfSlotSnapshot,
            answerLengthTarget: lengthTarget ?? undefined,
            // この画面に出すのは回答本文だけなので、本文を要点より先に書かせる。
            draftOrder: "answer-first",
            ...(heardContext ? { heardContext } : {}),
          }),
          signal: controller.signal,
        });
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
            if (
              partial.answer ||
              (partial.talkingPoints && partial.talkingPoints.length > 0)
            ) {
              hasGeneratedContent = true;
              clearQuickDraftTimer(turnId);
            }
            updateTurn(turnId, (turn) => ({
              ...turn,
              draft: mergeAnswerDraft(turn.draft, partial),
            }));
          }
          if (event === "done" && "draft" in data && data.draft) {
            hasGeneratedContent = true;
            clearQuickDraftTimer(turnId);
            const parsed = answerDraftSchema.parse(data.draft);
            updateTurn(turnId, {
              finalDraft: parsed,
              draft: parsed,
              warning: null,
            });
          }
        });
      };

      try {
        if (answerLanguage === "en") {
          // 英語面接では、判定が返す日本語訳を質問として使うので、判定を待ってから生成する。
          const classificationResult = await requestClassification(
            () => undefined,
          );
          if (!classificationResult) {
            throw new Error("質問判定に失敗しました");
          }
          if (discardIfNotQuestion(classificationResult)) {
            return;
          }
          turnCategory = classificationResult.category;
          const answerQuestion =
            classificationResult.question || normalizedQuestion;
          if (discardIfDuplicate(answerQuestion)) {
            return;
          }
          updateTurn(turnId, {
            classification: classificationResult,
            category: classificationResult.category,
            question: answerQuestion,
          });
          await requestAnswer(answerQuestion, classificationResult.category);
          return;
        }

        // 日本語の面接では、質問判定と回答案の生成を同時に走らせる。判定を待ってから生成を
        // 始めると、そのぶん回答が遅れる（判定に 1 秒前後かかる）。判定は、質問ではない発話と
        // 同じ質問の二重出しを捨てることと、分類の記録に使う。判定に失敗しても回答案は出す。
        void requestClassification((decision) => {
          if (!discardIfNotQuestion(decision)) {
            discardIfDuplicate(decision.question || normalizedQuestion);
          }
        })
          .then((classificationResult) => {
            if (classificationResult && !controller.signal.aborted) {
              turnCategory = classificationResult.category;
              updateTurn(turnId, {
                classification: classificationResult,
                category: classificationResult.category,
              });
            }
          })
          .catch(() => undefined);
        await requestAnswer(normalizedQuestion, turnCategory);
      } catch (caught) {
        clearQuickDraftTimer(turnId);
        if (caught instanceof DOMException && caught.name === "AbortError") {
          return;
        }
        updateTurn(turnId, {
          error:
            caught instanceof Error ? caught.message : "処理に失敗しました",
        });
      } finally {
        clearQuickDraftTimer(turnId);
        controllersRef.current.delete(turnId);
        updateTurn(turnId, { loading: false });
      }
    },
    [
      activeCompany,
      activeLearningBrief,
      activeProfile,
      activeProfiles,
      answerCompanies,
      answerLanguage,
      answerLengthTarget,
      answerModelMode,
      autoSource,
      clearQuickDraftTimer,
      fermiEstimationMode,
      hasSimilarRemoteQuestionTurn,
      question,
      ready,
      selfSlot,
      turns,
      updateTurn,
    ],
  );

  useEffect(() => {
    if (!ready || !autoGenerate || !autoRunId || !initialQuestion.trim()) {
      return;
    }
    if (lastAutoRunRef.current === autoRunId) {
      return;
    }
    lastAutoRunRef.current = autoRunId;
    void classifyAndGenerate(
      initialQuestion,
      autoSource,
      autoRunId,
      initialHeardContext,
    );
  }, [
    autoGenerate,
    autoRunId,
    autoSource,
    classifyAndGenerate,
    initialHeardContext,
    initialQuestion,
    ready,
  ]);

  function stopTurn(turnId: string) {
    controllersRef.current.get(turnId)?.abort();
    clearQuickDraftTimer(turnId);
    updateTurn(turnId, {
      loading: false,
      warning: "生成を停止しました。",
    });
  }

  function saveHistory(turn: AnswerTurn) {
    if (!turn.finalDraft) {
      return;
    }
    actions.saveSession({
      id: crypto.randomUUID(),
      mode,
      question: turn.finalDraft.question,
      answer: turn.finalDraft.answer,
      talkingPoints: turn.finalDraft.talkingPoints,
      evidenceUsed: turn.finalDraft.evidenceUsed,
      createdAt: new Date().toISOString(),
    });
    updateTurn(turn.id, { saved: true });
  }

  function submitManualQuestion() {
    const submittedQuestion = question.trim();
    if (ready && submittedQuestion) {
      setQuestion("");
    }
    void classifyAndGenerate(submittedQuestion, "manual");
  }

  function handleManualQuestionKeyDown(
    event: KeyboardEvent<HTMLTextAreaElement>,
  ) {
    if (event.key !== "Enter" || event.shiftKey) {
      return;
    }
    if (event.nativeEvent.isComposing) {
      return;
    }
    event.preventDefault();
    if (question.trim()) {
      submitManualQuestion();
    }
  }

  const visibleTurns = [...turns].reverse();

  return (
    <section className={cn("grid", compact ? "gap-1" : "gap-1.5")}>
      <section
        ref={answerChatRef}
        className={cn(
          compact
            ? "rounded-2xl p-3 shadow-none ring-1"
            : "rounded-[18px] p-3 shadow-none ring-1",
          isDark
            ? "bg-neutral-950 text-white ring-white/10"
            : "bg-white ring-black/[0.06]",
        )}
      >
        <div className={cn("grid", compact ? "gap-2" : "gap-2")}>
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.22em] text-[var(--accent)]">
              Answer Chat
            </p>
            <h2
              className={cn(
                "mt-1 font-semibold tracking-tight",
                compact ? "text-lg" : "text-xl",
              )}
            >
              {answerLanguage === "en" ? "English Answer Chat" : "回答チャット"}
            </h2>
          </div>
          <div className="grid w-full gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={cn(
                  "rounded-full px-4 py-2 text-xs font-semibold",
                  isDark
                    ? "bg-white/10 text-white/70"
                    : "bg-[#f5f5f7] text-[#6e6e73]",
                )}
              >
                {turns.length}件
              </span>
              <div
                className={cn(
                  "grid grid-cols-2 rounded-full p-1",
                  isDark ? "bg-white/10" : "bg-[#f5f5f7]",
                )}
                aria-label="回答モデル"
                role="group"
              >
                {answerModelOptions.map((option) => {
                  const selected = answerModelMode === option.mode;
                  return (
                    <button
                      key={option.mode}
                      type="button"
                      onClick={() => setAnswerModelMode(option.mode)}
                      className={[
                        "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-full px-3 text-xs font-semibold transition",
                        selected
                          ? isDark
                            ? "bg-white text-neutral-950 shadow-sm"
                            : "bg-[var(--accent)] text-white shadow-sm"
                          : isDark
                            ? "text-white/60 hover:bg-white/10 hover:text-white"
                            : "text-[#6e6e73] hover:bg-white hover:text-[#1d1d1f]",
                      ].join(" ")}
                    >
                      {option.mode === "fermi" ? (
                        <Brain className="h-3.5 w-3.5" aria-hidden />
                      ) : null}
                      <span>{option.label}</span>
                      <span
                        className={
                          selected
                            ? isDark
                              ? "text-neutral-500"
                              : "text-white/70"
                            : ""
                        }
                      >
                        {option.description}
                      </span>
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                onClick={() => {
                  setFermiEstimationMode((current) => !current);
                  setAnswerModelMode("fermi");
                  setAnswerLengthTarget((current) => Math.max(current, 600));
                }}
                aria-pressed={fermiEstimationMode}
                className={[
                  "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-full border px-3 text-xs font-semibold transition",
                  fermiEstimationMode
                    ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                    : isDark
                      ? "border-white/10 bg-white/5 text-white/70 hover:bg-white/10 hover:text-white"
                      : "border-neutral-950/10 bg-white text-[#6e6e73] hover:bg-[#f5f5f7] hover:text-[#1d1d1f]",
                ].join(" ")}
              >
                <Brain className="h-3.5 w-3.5" aria-hidden />
                フェルミ推定
              </button>
              <label
                className={cn(
                  "inline-flex min-h-9 min-w-[220px] flex-1 items-center gap-2 rounded-full border px-3 text-xs font-semibold sm:max-w-[360px]",
                  isDark
                    ? "border-white/10 bg-neutral-900 text-white/70"
                    : "border-neutral-950/10 bg-white text-[#6e6e73]",
                )}
              >
                <span className="shrink-0">
                  {answerLanguage === "en" ? "Temporary note" : "一時メモ"}
                </span>
                <input
                  type="text"
                  value={selfSlot}
                  onChange={(event) => setSelfSlot(event.target.value)}
                  className={cn(
                    "min-w-0 flex-1 bg-transparent text-xs font-semibold text-[#1d1d1f] outline-none placeholder:text-[#86868b]",
                    isDark
                      ? "text-white placeholder:text-white/40"
                      : "text-[#1d1d1f]",
                  )}
                  placeholder={
                    answerLanguage === "en"
                      ? "concise, confident tone"
                      : "具体例多め、論理的に"
                  }
                />
              </label>
              {answerModelMode === "fermi" ? (
                <label
                  className={cn(
                    "inline-flex min-h-9 w-full items-center gap-2 rounded-full px-3 text-xs font-semibold sm:w-[300px]",
                    isDark
                      ? "bg-white/10 text-white/70"
                      : "bg-[#f5f5f7] text-[#6e6e73]",
                  )}
                >
                  <span className="shrink-0">回答尺</span>
                  <input
                    type="range"
                    min={300}
                    max={900}
                    step={10}
                    value={answerLengthTarget}
                    onChange={(event) =>
                      setAnswerLengthTarget(Number(event.target.value))
                    }
                    className="h-2 min-w-0 flex-1 cursor-pointer accent-[var(--accent)]"
                  />
                  <span
                    className={cn(
                      "shrink-0 rounded-full px-2 py-0.5",
                      isDark
                        ? "bg-neutral-950 text-white"
                        : "bg-white text-[#1d1d1f]",
                    )}
                  >
                    約{answerLengthTarget}
                  </span>
                </label>
              ) : null}
            </div>
          </div>
        </div>

        <div
          className={cn(
            "grid overflow-y-auto pr-1",
            compact
              ? "mt-2 max-h-[260px] gap-2 sm:max-h-[300px]"
              : "mt-3 max-h-[360px] gap-3 sm:max-h-[440px]",
          )}
        >
          {turns.length === 0 ? (
            <div
              className={cn(
                "rounded-2xl p-4 text-[13px] font-medium leading-6",
                isDark
                  ? "bg-white/10 text-white/60"
                  : "bg-[#f5f5f7] text-[#6e6e73]",
              )}
            >
              {answerLanguage === "en"
                ? "When a question is detected, the Japanese translation and English answer will appear here. You can also enter a question manually."
                : "質問を検知すると、自動でここに回答案が追加されます。手動入力から追加することもできます。"}
            </div>
          ) : null}

          {visibleTurns.map((turn) => {
            const answer = turn.finalDraft?.answer ?? turn.draft.answer ?? "";

            return (
              <article key={turn.id} className="grid gap-2">
                <div className="flex justify-start">
                  <div
                    className={cn(
                      "max-w-[96%] rounded-2xl px-4 py-3",
                      isDark
                        ? "bg-white/10 text-white"
                        : "bg-[#f5f5f7] text-[#1d1d1f]",
                    )}
                  >
                    {turn.error ? (
                      <div className="flex items-start gap-2 rounded-2xl border border-amber-200 bg-amber-50 p-3 text-xs font-medium text-amber-900">
                        <AlertTriangle
                          className="mt-0.5 h-4 w-4 shrink-0"
                          aria-hidden
                        />
                        <span>{turn.error}</span>
                      </div>
                    ) : null}

                    <div className={turn.error ? "mt-3" : undefined}>
                      <p
                        className={cn(
                          "min-h-16 whitespace-pre-wrap text-[13px] font-semibold leading-[25px]",
                          isDark ? "text-white" : "text-[#1d1d1f]",
                        )}
                      >
                        {answer
                          ? renderEmphasizedText(answer)
                          : turn.loading
                            ? "回答案を作成中です。"
                            : "未生成です。"}
                      </p>
                    </div>

                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        <button
                          type="button"
                          // 押した人の操作として出し直す。聞き取った質問のまま渡すと、
                          // 「もう出ている質問」とみなされて何も起きない。
                          onClick={() =>
                            classifyAndGenerate(
                              turn.question,
                              "manual",
                              undefined,
                              turn.heardContext,
                            )
                          }
                          disabled={turn.loading}
                          className={cn(
                            "inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-[11px] font-semibold transition disabled:cursor-not-allowed disabled:text-[#86868b]",
                            isDark
                              ? "bg-neutral-950 text-white hover:bg-neutral-800"
                              : "bg-white hover:bg-[#e8e8ed]",
                          )}
                        >
                          <RotateCw className="h-3.5 w-3.5" aria-hidden />
                          再生成
                        </button>
                        <button
                          type="button"
                          onClick={() => saveHistory(turn)}
                          disabled={!turn.finalDraft || turn.saved}
                          className={cn(
                            "inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-[11px] font-semibold transition disabled:cursor-not-allowed disabled:text-[#86868b]",
                            isDark
                              ? "bg-neutral-950 text-white hover:bg-neutral-800"
                              : "bg-white hover:bg-[#e8e8ed]",
                          )}
                        >
                          <Save className="h-3.5 w-3.5" aria-hidden />
                          {turn.saved ? "保存済み" : "履歴に保存"}
                        </button>
                        {turn.loading ? (
                          <button
                            type="button"
                            onClick={() => stopTurn(turn.id)}
                            className="inline-flex h-9 items-center gap-1.5 rounded-full border border-red-300 bg-white px-3.5 text-[11px] font-semibold text-red-700 transition hover:bg-red-50"
                          >
                            <Square className="h-3.5 w-3.5" aria-hidden />
                            停止
                          </button>
                        ) : null}
                      </div>
                      <div className="min-w-[260px] flex-1">
                        <div
                          className={cn(
                            "w-full rounded-2xl px-4 py-3 text-white shadow-sm",
                            isDark ? "bg-violet-600" : "bg-[var(--accent)]",
                          )}
                        >
                          <p className="whitespace-pre-wrap text-[12px] font-semibold leading-[22px]">
                            {turnDisplayQuestion(turn)}
                          </p>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      </section>

      {transcriptPanel ? <div>{transcriptPanel}</div> : null}

      <div
        className={cn(
          compact
            ? "rounded-2xl p-3 shadow-none ring-1"
            : "rounded-[18px] p-3 shadow-none ring-1",
          isDark
            ? "bg-neutral-950 text-white ring-white/10"
            : "bg-white ring-black/[0.06]",
        )}
      >
        <FormField
          label={
            answerLanguage === "en" ? "Manual question input" : "手動質問入力"
          }
          className={isDark ? "text-white" : undefined}
        >
          <textarea
            className={
              isDark
                ? cn(
                    "rounded-2xl border border-white/10 bg-neutral-900 px-4 py-3 text-sm leading-7 text-white outline-none shadow-sm transition placeholder:text-white/40 focus:border-violet-400 focus:ring-4 focus:ring-violet-400/20",
                    compact ? "min-h-20" : "min-h-32",
                  )
                : compact
                  ? "min-h-20 rounded-2xl border border-black/[0.08] bg-white px-4 py-3 text-sm leading-7 text-[#1d1d1f] outline-none shadow-sm transition placeholder:text-[#86868b] focus:border-[var(--accent)] focus:ring-4 focus:ring-[var(--accent-ring)]"
                  : textareaClassName
            }
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            onKeyDown={handleManualQuestionKeyDown}
            placeholder={
              answerLanguage === "en"
                ? "例: What experience do you have leading a team?"
                : "例: これまでの経験について教えてください。"
            }
          />
        </FormField>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={submitManualQuestion}
            disabled={!question.trim()}
            className="inline-flex h-11 items-center gap-2 rounded-full bg-[var(--accent)] px-5 text-sm font-semibold text-white transition hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:bg-[#86868b]"
          >
            <Send className="h-4 w-4" aria-hidden />
            {answerLanguage === "en" ? "Create answer" : "回答案を作成"}
          </button>
          {manualNotice ? (
            <span className="text-sm font-medium text-amber-500">
              {manualNotice}
            </span>
          ) : null}
        </div>
      </div>
    </section>
  );
}
