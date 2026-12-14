import { z } from "zod";

import { type AnswerDraft, answerDraftSchema } from "@/lib/schemas/interview";

/**
 * 回答案の本体。ここまで揃っていれば、面接で読む文面としては完成している。
 * 残りの evidenceUsed、missingInformation、caution は内部管理用の付記。
 */
const answerDraftCoreSchema = z.object({
  question: z.string(),
  talkingPoints: z.array(z.string()).min(3),
  answer: z.string().trim().min(1),
});

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/**
 * 付記の途中で出力が終わった回答案を、本体はそのままに完成形にする。
 *
 * mercury-3 は、本文を書き終えたあとの付記の途中で出力を終えることがある
 * （実測: …"可能性がある。","  で終了）。出し直すと 2 秒ほど余計にかかり、表示済みの
 * 文面も別の文面に差し替わるので、本体が揃っていれば付記を空で補って使う。
 * 本文が途中で切れているときは本体が揃わないので null を返し、出し直しに任せる。
 */
export function completeAnswerDraft(partial: unknown): AnswerDraft | null {
  const core = answerDraftCoreSchema.safeParse(partial);
  if (!core.success) {
    return null;
  }
  const rest = partial as Record<string, unknown>;
  const draft = answerDraftSchema.safeParse({
    question: core.data.question,
    talkingPoints: core.data.talkingPoints.slice(0, 3),
    answer: core.data.answer,
    evidenceUsed: strings(rest.evidenceUsed),
    missingInformation: strings(rest.missingInformation),
    caution: typeof rest.caution === "string" ? rest.caution : null,
  });
  return draft.success ? draft.data : null;
}
