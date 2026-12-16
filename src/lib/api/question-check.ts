import { isEventStream, readSse } from "@/lib/api/read-sse";
import {
  questionClassificationSchema,
  type QuestionClassification,
} from "@/lib/schemas/interview";

/** 質問判定のうち先に届く部分。質問かどうかと、整えた質問の文。 */
export type QuestionDecision = Pick<
  QuestionClassification,
  "isQuestion" | "question"
>;

const questionDecisionSchema = questionClassificationSchema.pick({
  isQuestion: true,
  question: true,
});

/** 質問判定を、途中経過つきで受け取るための Accept ヘッダー。 */
export const questionCheckAccept = "text/event-stream";

/**
 * /api/classify-question の応答を読む（ブラウザ側）。
 *
 * 途中経過つきの応答では、質問かどうかが分かった時点で onDecision を呼ぶ（分類や理由が
 * 出終わるのを待たない）。まとめて返る応答（モックや、自分側の発話）でも同じように 1 回呼ぶ。
 * 判定の全体が届いていればそれを返し、届かないまま終わったら null を返す。onDecision が
 * 一度も呼ばれないのは、判定が届かなかったとき。
 */
export async function readQuestionCheck(
  response: Response,
  onDecision: (decision: QuestionDecision) => void,
): Promise<QuestionClassification | null> {
  if (!isEventStream(response)) {
    const classification = questionClassificationSchema.parse(
      await response.json(),
    );
    onDecision(classification);
    return classification;
  }

  let decided = false;
  let classification: QuestionClassification | null = null;
  await readSse(response, (event, data) => {
    if (event === "decision" && !decided) {
      decided = true;
      onDecision(questionDecisionSchema.parse(data));
    }
    if (event === "done") {
      classification = questionClassificationSchema.parse(data);
      if (!decided) {
        decided = true;
        onDecision(classification);
      }
    }
  });
  return classification;
}
