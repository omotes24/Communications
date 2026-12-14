import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { parseMercuryJson } from "@/lib/ai/mercury";
import { getServerEnv, structuredOutputModel } from "@/lib/openai/env";
import { extractOpenAIUsage } from "@/lib/tokens/usage";

const originalEnv = process.env;

describe("Mercury text provider env", () => {
  beforeEach(() => {
    process.env = { ...originalEnv };
    for (const key of Object.keys(process.env)) {
      if (
        key.startsWith("AI_") ||
        key.startsWith("OPENAI_") ||
        key.startsWith("MERCURY_")
      ) {
        delete process.env[key];
      }
    }
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("follows AI_PROVIDER when AI_TEXT_PROVIDER is unset", () => {
    const env = getServerEnv();
    expect(env.TEXT_PROVIDER).toBe("openai");
    expect(env.CLASSIFIER_MODEL).toBe("gpt-5.4-nano");
  });

  it("routes text models to Mercury but keeps transcription and company research on OpenAI", () => {
    process.env.AI_TEXT_PROVIDER = "mercury";

    const env = getServerEnv();

    expect(env.AI_PROVIDER).toBe("openai");
    expect(env.TEXT_PROVIDER).toBe("mercury");
    expect(env.CLASSIFIER_MODEL).toBe("mercury-3");
    expect(env.FAST_ANSWER_MODEL).toBe("mercury-3");
    expect(env.ANSWER_MODEL).toBe("mercury-3");
    expect(env.QUESTION_SOLVER_MODEL).toBe("mercury-3");
    expect(env.GROUP_DISCUSSION_MODEL).toBe("mercury-3");
    expect(env.INTERVIEW_LEARNING_MODEL).toBe("mercury-3");
    expect(structuredOutputModel(env)).toBe("mercury-3");
    expect(env.TRANSCRIPTION_MODEL).toBe("gpt-realtime-whisper");
    expect(env.COMPANY_RESEARCH_MODEL).toBe("gpt-5.6-sol");
    expect(env.MERCURY_FAST_REASONING_EFFORT).toBe("instant");
    expect(env.MERCURY_REASONING_EFFORT).toBe("medium");
  });
});

describe("parseMercuryJson", () => {
  const schema = z.object({ answer: z.string() });

  it("parses plain and fenced JSON", () => {
    expect(parseMercuryJson(schema, '{"answer":"a"}')).toEqual({ answer: "a" });
    expect(parseMercuryJson(schema, '```json\n{"answer":"b"}\n```')).toEqual({
      answer: "b",
    });
  });

  it("returns null for empty, invalid, or schema-mismatched content", () => {
    expect(parseMercuryJson(schema, null)).toBeNull();
    expect(parseMercuryJson(schema, "not json")).toBeNull();
    expect(parseMercuryJson(schema, '{"answer":1}')).toBeNull();
  });
});

describe("extractOpenAIUsage", () => {
  it("reads Chat Completions usage fields", () => {
    expect(
      extractOpenAIUsage({
        usage: {
          prompt_tokens: 100,
          completion_tokens: 40,
          prompt_tokens_details: { cached_tokens: 10 },
          completion_tokens_details: { reasoning_tokens: 5 },
        },
      }),
    ).toEqual({
      inputTokens: 100,
      cachedInputTokens: 10,
      outputTokens: 40,
      reasoningTokens: 5,
    });
  });
});
