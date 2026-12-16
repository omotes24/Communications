import { afterEach, describe, expect, it, vi } from "vitest";

import { getServerEnv } from "@/lib/openai/env";
import {
  answerServiceTierOptions,
  fastReasoningOptions,
} from "@/lib/openai/model-options";

describe("OpenAI options for the latency-critical calls", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("skips reasoning only on models that accept none", () => {
    vi.stubEnv("AI_PROVIDER", "openai");
    const env = getServerEnv();
    expect(fastReasoningOptions(env, "gpt-6-luna")).toEqual({
      reasoning: { effort: "none" },
    });
    expect(fastReasoningOptions(env, "gpt-5.6-luna")).toEqual({
      reasoning: { effort: "none" },
    });
    expect(fastReasoningOptions(env, "gpt-6.1-terra")).toEqual({});
  });

  it("uses Fast mode for answers unless turned off", () => {
    vi.stubEnv("AI_PROVIDER", "openai");
    expect(answerServiceTierOptions(getServerEnv())).toEqual({
      service_tier: "priority",
    });
    vi.stubEnv("OPENAI_ANSWER_SERVICE_TIER", "default");
    expect(answerServiceTierOptions(getServerEnv())).toEqual({});
  });

  it("sends nothing OpenAI-specific through a compatible API", () => {
    vi.stubEnv("AI_PROVIDER", "openai");
    vi.stubEnv("OPENAI_BASE_URL", "https://example.test/v1");
    const env = getServerEnv();
    expect(fastReasoningOptions(env, "gpt-6-luna")).toEqual({});
    expect(answerServiceTierOptions(env)).toEqual({});
  });
});
