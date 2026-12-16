import type {
  AnswerConversationTurn,
  AnswerDraft,
} from "@/lib/schemas/interview";

/** 回答案の途中経過を、それまでに届いた内容に重ねる。届いていない一覧は前のものを残す。 */
export function mergeAnswerDraft(
  current: Partial<AnswerDraft>,
  next: Partial<AnswerDraft>,
): Partial<AnswerDraft> {
  return {
    ...current,
    ...next,
    talkingPoints: next.talkingPoints ?? current.talkingPoints,
    evidenceUsed: next.evidenceUsed ?? current.evidenceUsed,
    missingInformation: next.missingInformation ?? current.missingInformation,
  };
}

function compactForContext(text: string, maxLength: number): string {
  return Array.from(text.replace(/\s+/g, " ").trim())
    .slice(0, maxLength)
    .join("");
}

type ConversationSourceTurn = {
  question: string;
  draft: Partial<AnswerDraft>;
  finalDraft: AnswerDraft | null;
};

/** 回答案の生成に渡す直近の会話（質問と、出した回答の冒頭）。 */
export function buildConversationContext(
  turns: ConversationSourceTurn[],
  maxTurns = 6,
): AnswerConversationTurn[] {
  return turns
    .map((turn) => ({
      question: compactForContext(
        turn.finalDraft?.question ?? turn.question,
        220,
      ),
      answer: compactForContext(
        turn.finalDraft?.answer ?? turn.draft.answer ?? "",
        360,
      ),
    }))
    .filter((turn) => turn.question && turn.answer)
    .slice(-maxTurns);
}
