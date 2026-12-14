import type { ServerEnv } from "@/lib/openai/env";

/**
 * 推論を省ける（reasoning.effort に none を指定できる）モデル。質問の判定と通常の回答案は、
 * 推論なしでいちばん速く返す（gpt-6-luna の実測で、回答案の出始めまで約 0.4 秒）。
 */
const noReasoningModels = ["gpt-6-luna", "gpt-6-sol", "gpt-5.6-luna"];

function matchesModel(model: string, candidate: string): boolean {
  const normalized = model.trim().toLowerCase();
  return normalized === candidate || normalized.startsWith(`${candidate}-`);
}

/** OpenAI に直接つないでいるか（互換 API や Groq には OpenAI 固有の指定を送らない）。 */
function isDirectOpenAI(env: ServerEnv): boolean {
  return env.AI_PROVIDER === "openai" && !env.OPENAI_BASE_URL;
}

/** 速さを優先する呼び出し（質問の判定・通常の回答案）の推論の指定。 */
export function fastReasoningOptions(
  env: ServerEnv,
  model: string,
): { reasoning?: { effort: "none" } } {
  return isDirectOpenAI(env) &&
    noReasoningModels.some((candidate) => matchesModel(model, candidate))
    ? { reasoning: { effort: "none" } }
    : {};
}

/**
 * 回答案の処理の速さ。Fast モードは service_tier に fast か priority を指定する
 * （同じ動き。SDK の型にあるのは priority）。
 */
export function answerServiceTierOptions(env: ServerEnv): {
  service_tier?: "priority";
} {
  return isDirectOpenAI(env) && env.OPENAI_ANSWER_SERVICE_TIER === "fast"
    ? { service_tier: "priority" }
    : {};
}
