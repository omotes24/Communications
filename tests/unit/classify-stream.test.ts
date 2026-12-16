import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { POST as classifyQuestion } from "@/app/api/classify-question/route";
import { extractQuestionDecision } from "@/lib/openai/partial-json";
import { getWalletBalance, resetTestTokenState } from "@/lib/tokens/service";

const { responsesStream, responsesParse } = vi.hoisted(() => ({
  responsesStream: vi.fn(),
  responsesParse: vi.fn(),
}));

// OpenAI SDK はブラウザに似た環境（jsdom）では生成を拒むので、通信部分だけ差し替える。
vi.mock("openai", () => ({
  default: class {
    responses = { stream: responsesStream, parse: responsesParse };
  },
}));

const testUserId = "00000000-0000-4000-8000-000000000001";
const originalEnv = process.env;

const classification = {
  isQuestion: true,
  confidence: 0.93,
  question: "志望理由を教えてください。",
  category: "motivation",
  requiresPersonalExample: false,
  reason: "志望理由を尋ねている。",
};

/** 出力を少しずつ返す、OpenAI のストリームの代わり。 */
function fakeStream(chunks: string[], options: { failAfter?: number } = {}) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const [index, delta] of chunks.entries()) {
        if (options.failAfter === index) {
          throw new Error("upstream failed");
        }
        yield { type: "response.output_text.delta", delta };
      }
    },
    finalResponse: async () => ({
      output_parsed: JSON.parse(chunks.join("")) as unknown,
      usage: { input_tokens: 200, output_tokens: 70 },
    }),
  };
}

function request(accept?: string): Request {
  return new Request("http://localhost/api/classify-question", {
    method: "POST",
    headers: accept ? { Accept: accept } : {},
    body: JSON.stringify({
      transcript: "では、志望理由を教えてください",
      speaker: "remote",
      source: "remote-audio",
    }),
  });
}

async function readEvents(
  response: Response,
): Promise<Array<{ event: string; data: unknown }>> {
  const text = await response.text();
  return text
    .split("\n\n")
    .filter(Boolean)
    .map((frame) => {
      const [eventLine, dataLine] = frame.split("\n");
      return {
        event: eventLine.slice("event: ".length),
        data: JSON.parse(dataLine.slice("data: ".length)) as unknown,
      };
    });
}

describe("question check sent as a stream", () => {
  beforeEach(() => {
    process.env = {
      ...originalEnv,
      AI_MOCK_MODE: "false",
      AI_PROVIDER: "openai",
      OPENAI_API_KEY: "test-openai-key",
      TEST_AUTH_USER_ID: testUserId,
      TOKEN_TEST_MODE: "true",
    };
    resetTestTokenState(testUserId, 1_000_000);
    responsesStream.mockReset();
    responsesParse.mockReset();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("sends the decision before the rest of the check", async () => {
    const full = JSON.stringify(classification);
    const cut = full.indexOf(',"category"');
    responsesStream.mockReturnValue(
      fakeStream([full.slice(0, 30), full.slice(30, cut), full.slice(cut)]),
    );

    const response = await classifyQuestion(request("text/event-stream"));

    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const events = await readEvents(response);
    expect(events.map((item) => item.event)).toEqual(["decision", "done"]);
    expect(events[0].data).toEqual({
      isQuestion: true,
      question: "志望理由を教えてください。",
    });
    expect(events[1].data).toEqual(classification);
    expect(responsesParse).not.toHaveBeenCalled();
    // 利用したぶんが引かれている。
    const wallet = await getWalletBalance(testUserId);
    expect(wallet.available_balance).toBeLessThan(1_000_000);
    expect(wallet.reserved_balance).toBe(0);
  });

  it("reports a failure as an event and gives the reserved tokens back", async () => {
    const full = JSON.stringify(classification);
    responsesStream.mockReturnValue(
      fakeStream([full.slice(0, 10), full.slice(10)], { failAfter: 1 }),
    );

    const response = await classifyQuestion(request("text/event-stream"));

    const events = await readEvents(response);
    expect(events.map((item) => item.event)).toEqual(["error"]);
    const wallet = await getWalletBalance(testUserId);
    expect(wallet.available_balance).toBe(1_000_000);
    expect(wallet.reserved_balance).toBe(0);
  });

  it("answers with plain JSON when the caller does not ask for a stream", async () => {
    responsesParse.mockResolvedValue({
      output_parsed: classification,
      usage: { input_tokens: 200, output_tokens: 70 },
    });

    const response = await classifyQuestion(request());

    expect(response.headers.get("content-type")).toContain("application/json");
    await expect(response.json()).resolves.toEqual(classification);
    expect(responsesStream).not.toHaveBeenCalled();
  });
});

describe("reading the decision from a partial question check", () => {
  const full = JSON.stringify(classification);

  it("waits until both the verdict and the whole question are there", () => {
    const questionEnd = full.indexOf('","category"') + 1;
    for (let length = 0; length < questionEnd; length += 1) {
      expect(extractQuestionDecision(full.slice(0, length)), `${length}`).toBe(
        null,
      );
    }
    for (let length = questionEnd; length <= full.length; length += 1) {
      expect(extractQuestionDecision(full.slice(0, length))).toEqual({
        isQuestion: true,
        question: "志望理由を教えてください。",
      });
    }
  });

  it("reads quotes and line breaks inside the question", () => {
    const text = JSON.stringify({
      isQuestion: true,
      confidence: 0.8,
      question: '「強み」と "弱み" を\n教えてください。',
      category: "strength",
    });
    expect(extractQuestionDecision(text)?.question).toBe(
      '「強み」と "弱み" を\n教えてください。',
    );
    // 閉じる引用符の手前（エスケープされた引用符まで）では、まだ返さない。
    const cut = text.indexOf("弱み") + 4;
    expect(extractQuestionDecision(text.slice(0, cut))).toBeNull();
  });

  it("reads a verdict that it is not a question", () => {
    expect(
      extractQuestionDecision(
        '{"isQuestion": false, "confidence": 0.9, "question": "", "categ',
      ),
    ).toEqual({ isQuestion: false, question: "" });
  });
});
