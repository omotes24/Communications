import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { POST as generateAnswer } from "@/app/api/generate-answer/route";
import {
  answerDraftSchema,
  answerFirstDraftSchema,
} from "@/lib/schemas/interview";
import { resetTestTokenState } from "@/lib/tokens/service";

const { responsesStream } = vi.hoisted(() => ({ responsesStream: vi.fn() }));

// OpenAI SDK はブラウザに似た環境（jsdom）では生成を拒むので、通信部分だけ差し替える。
vi.mock("openai", () => ({
  default: class {
    responses = { stream: responsesStream };
  },
}));

const testUserId = "00000000-0000-4000-8000-000000000001";
const originalEnv = process.env;

const draft = {
  question: "学生時代に力を入れたことを教えてください。",
  answer: "私が最も力を入れたのは、塾講師のアルバイトです。",
  talkingPoints: ["結論", "工夫", "成果"],
  evidenceUsed: [],
  missingInformation: [],
  caution: null,
};

function fakeStream(text: string) {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "response.output_text.delta", delta: text.slice(0, 40) };
      yield { type: "response.output_text.delta", delta: text.slice(40) };
    },
    // 並びを変えたスキーマでも読めることを確かめるため、解析済みの値は返さない。
    finalResponse: async () => ({
      output_parsed: null,
      usage: { input_tokens: 900, output_tokens: 300 },
    }),
  };
}

function request(extra: Record<string, unknown>): Request {
  return new Request("http://localhost/api/generate-answer", {
    method: "POST",
    body: JSON.stringify({
      question: "学生時代に力を入れたことを教えてください。",
      category: "experience",
      profile: null,
      company: null,
      ...extra,
    }),
  });
}

function sentPropertyOrder(): string[] {
  const body = responsesStream.mock.calls.at(-1)?.[0] as {
    text: { format: { schema: { properties: Record<string, unknown> } } };
  };
  return Object.keys(body.text.format.schema.properties);
}

async function readDone(response: Response): Promise<unknown> {
  const text = await response.text();
  const frame = text
    .split("\n\n")
    .find((item) => item.startsWith("event: done"));
  if (!frame) {
    throw new Error(`done が届いていない: ${text.slice(0, 200)}`);
  }
  return JSON.parse(frame.split("\n")[1].slice("data: ".length)) as unknown;
}

describe("order of the answer draft fields", () => {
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
    responsesStream.mockReturnValue(fakeStream(JSON.stringify(draft)));
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("writes the points before the answer unless asked otherwise", async () => {
    const response = await generateAnswer(request({}));
    expect(sentPropertyOrder().slice(0, 3)).toEqual([
      "question",
      "talkingPoints",
      "answer",
    ]);
    await expect(readDone(response)).resolves.toMatchObject({ draft });
  });

  it("writes the answer before the points when asked", async () => {
    const response = await generateAnswer(
      request({ draftOrder: "answer-first" }),
    );
    expect(sentPropertyOrder().slice(0, 3)).toEqual([
      "question",
      "answer",
      "talkingPoints",
    ]);
    await expect(readDone(response)).resolves.toMatchObject({ draft });
  });

  it("keeps the same fields in both orders", () => {
    expect(Object.keys(answerFirstDraftSchema.shape).sort()).toEqual(
      Object.keys(answerDraftSchema.shape).sort(),
    );
    expect(answerFirstDraftSchema.parse(draft)).toEqual(
      answerDraftSchema.parse(draft),
    );
  });

  it("rejects an order it does not know", async () => {
    const response = await generateAnswer(request({ draftOrder: "sideways" }));
    expect(response.status).toBe(400);
  });
});

describe("the interviewer's utterance sent with the question", () => {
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
    responsesStream.mockReturnValue(fakeStream(JSON.stringify(draft)));
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  function sentInput(): string {
    return (responsesStream.mock.calls.at(-1)?.[0] as { input: string }).input;
  }

  it("reaches the model next to the question", async () => {
    const heardContext =
      "ではですね、〇〇さんは社会人と学生の違いってどういうところだと思いますか？";
    const response = await generateAnswer(
      request({ question: "どういうところだと思いますか？", heardContext }),
    );
    expect(response.status).toBe(200);
    expect(sentInput()).toContain(
      `質問: どういうところだと思いますか？\n面接官の発話: ${heardContext}`,
    );
    await expect(readDone(response)).resolves.toMatchObject({ draft });
  });

  it("is left out when the request has none", async () => {
    const response = await generateAnswer(request({}));
    expect(response.status).toBe(200);
    expect(sentInput()).not.toContain("面接官の発話");
  });

  it("is refused when it is far longer than what the screens send", async () => {
    const response = await generateAnswer(
      request({ heardContext: "あ".repeat(1001) }),
    );
    expect(response.status).toBe(400);
    expect(responsesStream).not.toHaveBeenCalled();
  });
});
