import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { POST as learnInterviewContext } from "@/app/api/learn-interview-context/route";
import { POST as researchCompany } from "@/app/api/research-company/route";
import { generateMercuryStructured } from "@/lib/ai/mercury";
import { getServerEnv } from "@/lib/openai/env";
import { toPublicError } from "@/lib/privacy/logging";
import { resetTestTokenState } from "@/lib/tokens/service";
import {
  createEmptyCompanyProfile,
  createEmptyUserProfile,
} from "@/lib/schemas/interview";
import {
  COMPANY_RESEARCH_OUTPUT_TOKEN_LIMIT,
  INTERVIEW_LEARNING_OUTPUT_TOKEN_LIMIT,
} from "@/lib/tokens/ai-estimates";

const { responsesCreate, chatCreate } = vi.hoisted(() => ({
  responsesCreate: vi.fn(),
  chatCreate: vi.fn(),
}));

// OpenAI SDK はブラウザに似た環境（jsdom）では生成を拒むので、通信部分だけ差し替える。
vi.mock("openai", () => ({
  default: class {
    responses = { create: responsesCreate };
    chat = { completions: { create: chatCreate } };
  },
}));

const testUserId = "00000000-0000-4000-8000-000000000001";
const originalEnv = process.env;

const researchOutput = {
  label: "三井住友信託銀行 調査メモ",
  companyName: "三井住友信託銀行",
  business: "信託と銀行の両方の機能を持つ。",
  philosophy: "託された未来をひらく。",
  targetRole: "全国転勤型",
  jobDescription: "法人・個人の資産に関わる提案。",
  requiredSkills: "課題を聞き取る力。",
  interviewFocus: "なぜ信託か。",
  attraction: "長期で顧客に関われる。",
  reverseQuestions: "若手の配属の決まり方。",
  researchSummary: "要約。",
  researchSources: ["https://example.com/recruit"],
  fitHypotheses: ["現場の課題を形にした経験を接続できる。"],
  interviewAngles: ["結論から話す。"],
};

function researchRequest(): Request {
  return new Request("http://localhost/api/research-company", {
    method: "POST",
    body: JSON.stringify({
      selfInfo: "野生動物の検知システムを現地に実装した",
      companyName: "三井住友信託銀行",
      companyDetails: "採用ページ https://example.com/recruit",
      desiredCourse: "全国転勤型",
      additionalNotes: "",
    }),
  });
}

describe("AI output cut off at the token limit", () => {
  beforeEach(() => {
    process.env = {
      ...originalEnv,
      AI_MOCK_MODE: "false",
      AI_PROVIDER: "openai",
      OPENAI_API_KEY: "test-openai-key",
      MERCURY_API_KEY: "test-mercury-key",
      TEST_AUTH_USER_ID: testUserId,
      TOKEN_TEST_MODE: "true",
    };
    resetTestTokenState(testUserId, 1_000_000);
    responsesCreate.mockReset();
    chatCreate.mockReset();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("retries company research with a larger limit when the output is cut off", async () => {
    const full = JSON.stringify(researchOutput);
    responsesCreate
      .mockResolvedValueOnce({
        status: "incomplete",
        output_text: full.slice(0, 120),
        output: [],
        usage: { input_tokens: 1000, output_tokens: 16000 },
      })
      .mockResolvedValueOnce({
        status: "completed",
        output_text: full,
        output: [{ type: "web_search_call" }],
        usage: { input_tokens: 1000, output_tokens: 7000 },
      });

    const response = await researchCompany(researchRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      companyName: "三井住友信託銀行",
      researchSummary: "要約。",
    });
    expect(responsesCreate).toHaveBeenCalledTimes(2);
    expect(responsesCreate.mock.calls[0][0].max_output_tokens).toBe(
      COMPANY_RESEARCH_OUTPUT_TOKEN_LIMIT,
    );
    expect(responsesCreate.mock.calls[1][0].max_output_tokens).toBe(
      COMPANY_RESEARCH_OUTPUT_TOKEN_LIMIT * 2,
    );
  });

  it("answers with a plain message when company research stays cut off", async () => {
    responsesCreate.mockResolvedValue({
      status: "incomplete",
      output_text: '{"label":"三井住友信託銀行 調査メモ","companyName":"三井',
      output: [],
      usage: { input_tokens: 1000, output_tokens: 16000 },
    });

    const response = await researchCompany(researchRequest());

    expect(response.status).toBe(502);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("企業調査結果の解析に失敗しました");
    expect(responsesCreate).toHaveBeenCalledTimes(2);
  });

  it("does not retry company research when a complete output is unreadable", async () => {
    responsesCreate.mockResolvedValue({
      status: "completed",
      output_text: "",
      output: [],
      usage: { input_tokens: 1000, output_tokens: 10 },
    });

    const response = await researchCompany(researchRequest());

    expect(response.status).toBe(502);
    expect(responsesCreate).toHaveBeenCalledTimes(1);
  });

  it("retries the pre-interview learning with a larger limit when the output is cut off", async () => {
    const memo = {
      brief: "結論から話す。",
      keyPoints: ["現場の課題を形にした経験"],
      caution: null,
    };
    const learnRequest = () =>
      new Request("http://localhost/api/learn-interview-context", {
        method: "POST",
        body: JSON.stringify({
          profile: createEmptyUserProfile(),
          company: createEmptyCompanyProfile(),
          selfInfo: "野生動物の検知システムを現地に実装した",
          desiredCourse: "全国転勤型",
          additionalNotes: "",
        }),
      });
    responsesCreate
      .mockResolvedValueOnce({
        status: "incomplete",
        output_text: '{"brief":"結論から話す。","keyPoints":["現場の',
        usage: { input_tokens: 1000, output_tokens: 5000 },
      })
      .mockResolvedValueOnce({
        status: "completed",
        output_text: JSON.stringify(memo),
        usage: { input_tokens: 1000, output_tokens: 900 },
      });

    const response = await learnInterviewContext(learnRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(memo);
    expect(responsesCreate).toHaveBeenCalledTimes(2);
    expect(responsesCreate.mock.calls[0][0].max_output_tokens).toBe(
      INTERVIEW_LEARNING_OUTPUT_TOKEN_LIMIT,
    );
    expect(responsesCreate.mock.calls[1][0].max_output_tokens).toBe(
      INTERVIEW_LEARNING_OUTPUT_TOKEN_LIMIT * 2,
    );

    // 切れたままなら、JSON の例外ではなく平易な文で返す。
    responsesCreate.mockReset();
    responsesCreate.mockResolvedValue({
      status: "incomplete",
      output_text: '{"brief":"結論',
      usage: { input_tokens: 1000, output_tokens: 10000 },
    });
    const failed = await learnInterviewContext(learnRequest());
    expect(failed.status).toBe(502);
    expect(((await failed.json()) as { error: string }).error).toBe(
      "面接前学習メモの解析に失敗しました",
    );
    expect(responsesCreate).toHaveBeenCalledTimes(2);
  });

  it("asks Mercury again with twice the limit when the output is cut off", async () => {
    process.env.AI_TEXT_PROVIDER = "mercury";
    const schema = z.object({ brief: z.string() });
    chatCreate
      .mockResolvedValueOnce({
        choices: [
          { finish_reason: "length", message: { content: '{"brief":"途中' } },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 100 },
      })
      .mockResolvedValueOnce({
        choices: [
          { finish_reason: "stop", message: { content: '{"brief":"全文"}' } },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 120 },
      });

    const result = await generateMercuryStructured({
      env: getServerEnv(),
      model: "mercury-3",
      input: "入力",
      schema,
      name: "memo",
      maxOutputTokens: 100,
    });

    expect(result.output_parsed).toEqual({ brief: "全文" });
    expect(chatCreate).toHaveBeenCalledTimes(2);
    expect(chatCreate.mock.calls[0][0].max_completion_tokens).toBe(100);
    expect(chatCreate.mock.calls[0][0].reasoning_effort).toBe("medium");
    expect(chatCreate.mock.calls[1][0].max_completion_tokens).toBe(200);
    // 推論で上限を使い切らないよう、やり直しは速度優先の設定にする。
    expect(chatCreate.mock.calls[1][0].reasoning_effort).toBe("instant");
    // 切れた出力は見せ直さず、最初から出し直す。
    expect(chatCreate.mock.calls[1][0].messages).toHaveLength(2);
  });

  it("shows Mercury the mismatched output when the schema is not followed", async () => {
    process.env.AI_TEXT_PROVIDER = "mercury";
    const schema = z.object({ brief: z.string() });
    chatCreate
      .mockResolvedValueOnce({
        choices: [
          {
            finish_reason: "stop",
            message: { content: '{"memo":"別のキー"}' },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 20 },
      })
      .mockResolvedValueOnce({
        choices: [
          { finish_reason: "stop", message: { content: '{"brief":"直した"}' } },
        ],
        usage: { prompt_tokens: 30, completion_tokens: 20 },
      });

    const result = await generateMercuryStructured({
      env: getServerEnv(),
      model: "mercury-3",
      input: "入力",
      schema,
      name: "memo",
      maxOutputTokens: 100,
    });

    expect(result.output_parsed).toEqual({ brief: "直した" });
    expect(chatCreate.mock.calls[1][0].max_completion_tokens).toBe(100);
    expect(chatCreate.mock.calls[1][0].messages).toHaveLength(4);
  });

  it("never shows the parser's own message to the user", () => {
    const message = toPublicError(
      new SyntaxError(
        "Unterminated string in JSON at position 7100 (line 1 column 7101)",
      ),
    );
    expect(message).toBe("応答の解析に失敗しました。もう一度お試しください。");
  });
});
