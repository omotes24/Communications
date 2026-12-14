import { describe, expect, it } from "vitest";

import { completeAnswerDraft } from "@/lib/ai/complete-answer-draft";
import { parseTolerantJson } from "@/lib/ai/tolerant-json";
import { answerDraftSchema } from "@/lib/schemas/interview";

function readSoFar(text: string): unknown {
  return parseTolerantJson(text, { dropIncompleteTail: true });
}

const head =
  '{"question":"志望理由は何でしょうか。","talkingPoints":["結論","経緯","入社後"],"answer":"私が志望する理由は、長期で顧客に関われるからです。"';

describe("answer draft cut off after the answer", () => {
  it("keeps the answer and fills the notes that are missing", () => {
    const endings = [
      "",
      ',"evidenceUsed":["会社調査メモ","',
      ',"evidenceUsed":["会社調査メモ"],"missingInformation":["深掘りされる可能性がある。","',
      ',"evidenceUsed":["会社調査メモ"],"missingInformation":[],"caution":nu',
      ',"evidenceUsed":["会社調査メモ"],"missingInformation":[],"caution":"数字は確認',
    ];
    for (const ending of endings) {
      const draft = completeAnswerDraft(readSoFar(head + ending));
      expect(draft, ending).not.toBeNull();
      expect(answerDraftSchema.safeParse(draft).success).toBe(true);
      expect(draft?.answer).toBe(
        "私が志望する理由は、長期で顧客に関われるからです。",
      );
      expect(draft?.talkingPoints).toEqual(["結論", "経緯", "入社後"]);
      expect(draft?.caution).toBeNull();
    }
    expect(
      completeAnswerDraft(
        readSoFar(
          `${head},"evidenceUsed":["会社調査メモ"],"missingInformation":["深掘りされる可能性がある。","`,
        ),
      ),
    ).toMatchObject({
      evidenceUsed: ["会社調査メモ"],
      missingInformation: ["深掘りされる可能性がある。"],
    });
  });

  it("does not make up an answer that was cut off", () => {
    const incomplete = [
      '{"question":"志望理由は何でしょうか。","talkingPoints":["結論","経緯","入社後"],"answer":"私が志望する理由は、長期で',
      '{"question":"志望理由は何でしょうか。","talkingPoints":["結論","経緯","',
      '{"question":"志望理由は何でしょうか。","talkingPoints":["結論","経緯"],"answer":"要点が 2 つしかない。"}',
      '{"question":"志望理由は何でしょうか。","talkingPoints":["結論","経緯","入社後"],"answer":"  "}',
      "{",
    ];
    for (const text of incomplete) {
      expect(completeAnswerDraft(readSoFar(text)), text).toBeNull();
    }
    expect(completeAnswerDraft(null)).toBeNull();
    expect(completeAnswerDraft("文字列")).toBeNull();
  });
});
