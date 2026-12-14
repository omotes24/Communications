import "server-only";

import OpenAI from "openai";
import { zodResponseFormat } from "openai/helpers/zod";
import type {
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import type { z } from "zod";

import { parseTolerantJson } from "@/lib/ai/tolerant-json";
import {
  assertMercuryKey,
  type MercuryReasoningEffort,
  type ServerEnv,
} from "@/lib/openai/env";

/**
 * Mercury (Inception Labs の拡散型LLM) は OpenAI の Chat Completions 互換 API のみを
 * 提供し、Responses API は使えない。テキスト生成ルートはこのヘルパー経由で
 * Chat Completions + response_format(json_schema) を呼ぶ。
 */

export type MercurySpeed = "fast" | "standard";

export type MercuryStructuredRequest<Schema extends z.ZodType> = {
  env: ServerEnv;
  model: string;
  instructions?: string;
  input: string;
  schema: Schema;
  name: string;
  maxOutputTokens?: number;
  speed?: MercurySpeed;
  signal?: AbortSignal;
  timeoutMs?: number;
  /**
   * ストリーミングでだけ使う。この時間がたっても本文が 1 文字も届かないとき、同じ
   * リクエストをもう 1 本並行して出し、先に本文が届いたほうを使う。
   */
  hedgeAfterMs?: number;
  /**
   * 出力がスキーマどおりに読めないとき、出し直す前に呼ぶ。渡すのは読めたところまでの値
   * （途中で切れた末尾の項目は落としてある）。欠けた項目を補って完成形にできるなら返し、
   * できないなら null を返す。ストリーミングでは、表示済みの文面を出し直しで差し替えずに済む。
   */
  salvage?: (partial: unknown) => z.infer<Schema> | null;
};

/**
 * 面接中の回答案で、2 本目を出すまでの待ち時間。
 * 本文の出始めはふつう 1.1〜1.5 秒（mercury-3、reasoning_effort=none）だが、約 200 回の
 * 実測で 6 回は 3 秒を超えた（最長 8.7 秒）。止まったときだけ 2 本目が出る長さにしてある。
 */
export const answerHedgeAfterMs = 2_000;

/**
 * Responses API の ParsedResponse と同じ形（output_parsed / usage）で返し、
 * 呼び出し側の `response.output_parsed` と `extractOpenAIUsage(response)` を
 * そのまま使えるようにする。
 */
export type MercuryStructuredResult<T> = {
  output_parsed: T | null;
  usage: unknown;
};

export function createMercuryClient(
  env: ServerEnv,
  options: { timeoutMs?: number } = {},
): OpenAI {
  return new OpenAI({
    apiKey: assertMercuryKey(env),
    baseURL: env.MERCURY_BASE_URL,
    timeout: options.timeoutMs,
  });
}

function reasoningEffortFor(
  env: ServerEnv,
  speed: MercurySpeed | undefined,
): MercuryReasoningEffort {
  return speed === "fast"
    ? env.MERCURY_FAST_REASONING_EFFORT
    : env.MERCURY_REASONING_EFFORT;
}

/**
 * response_format の json_schema は、経由するゲートウェイによっては強制されず、
 * 「何らかの JSON」しか返らないことがある（Vercel AI Gateway 経由の mercury-3 で確認）。
 * プロンプトからスキーマが読めないとモデルはキーを創作するので、スキーマ本体を
 * システムメッセージにも書いておく。
 */
function buildSchemaInstruction(jsonSchema: unknown): string {
  return [
    "出力は、次の JSON Schema に厳密に従う JSON オブジェクト 1 つだけにしてください。",
    "スキーマにないキーを足さず、required のキーをすべて含め、キー名を変えず、説明文やコードブロックを付けないでください。",
    JSON.stringify(jsonSchema),
  ].join("\n");
}

const schemaRetryMessage =
  "直前の出力は指定した JSON Schema に合っていません。同じ内容を、スキーマどおりのキーと型の JSON オブジェクト 1 つだけで出力し直してください。";

function buildRequestBody<Schema extends z.ZodType>(
  request: MercuryStructuredRequest<Schema>,
  previousOutput?: string,
) {
  const responseFormat = zodResponseFormat(request.schema, request.name);
  const schemaInstruction = buildSchemaInstruction(
    responseFormat.json_schema.schema,
  );
  const messages: ChatCompletionMessageParam[] = [
    {
      role: "system",
      content: request.instructions
        ? `${request.instructions}\n\n${schemaInstruction}`
        : schemaInstruction,
    },
    { role: "user", content: request.input },
  ];
  if (previousOutput !== undefined) {
    // スキーマに合わない出力が返ったときの、1 回だけのやり直し。
    messages.push(
      { role: "assistant", content: previousOutput },
      { role: "user", content: schemaRetryMessage },
    );
  }

  return {
    model: request.model,
    messages,
    response_format: responseFormat,
    ...(request.maxOutputTokens
      ? { max_completion_tokens: request.maxOutputTokens }
      : {}),
    // Mercury 独自の "instant" を含むため OpenAI SDK の型から外れる。
    reasoning_effort: reasoningEffortFor(request.env, request.speed),
  };
}

function stripCodeFence(content: string): string {
  const trimmed = content.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced ? fenced[1] : trimmed;
}

export function parseMercuryJson<Schema extends z.ZodType>(
  schema: Schema,
  content: string | null | undefined,
): z.infer<Schema> | null {
  if (!content) {
    return null;
  }
  try {
    const result = schema.safeParse(parseJsonLoosely(stripCodeFence(content)));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/** カンマ抜けのような機械的に直せる崩れは、出し直させずに読む。 */
function parseJsonLoosely(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return parseTolerantJson(text);
  }
}

/** スキーマどおりに読めなければ、読めたところまでから完成形を作れるかを試す。 */
function parseOrSalvage<Schema extends z.ZodType>(
  request: MercuryStructuredRequest<Schema>,
  content: string | null | undefined,
): z.infer<Schema> | null {
  const parsed = parseMercuryJson(request.schema, content);
  if (parsed !== null || !request.salvage || !content) {
    return parsed;
  }
  try {
    const salvaged = request.salvage(
      parseTolerantJson(stripCodeFence(content), { dropIncompleteTail: true }),
    );
    const checked = request.schema.safeParse(salvaged);
    return salvaged !== null && checked.success ? checked.data : null;
  } catch {
    return null;
  }
}

export async function generateMercuryStructured<Schema extends z.ZodType>(
  request: MercuryStructuredRequest<Schema>,
): Promise<MercuryStructuredResult<z.infer<Schema>>> {
  const client = createMercuryClient(request.env, {
    timeoutMs: request.timeoutMs,
  });
  const response = await client.chat.completions.create(
    buildRequestBody(
      request,
    ) as unknown as ChatCompletionCreateParamsNonStreaming,
    { signal: request.signal },
  );
  const choice = response.choices[0];
  const content = choice?.message.content;
  const parsed = parseOrSalvage(request, content);
  if (parsed !== null) {
    return { output_parsed: parsed, usage: response.usage };
  }
  return retryMercuryStructured(
    client,
    request,
    content ?? "",
    choice?.finish_reason === "length",
    response.usage,
  );
}

/**
 * 読めない出力が返ったときの、1 回だけのやり直し。
 * 上限で途中まで切れた出力は、上限を 2 倍にして最初から出し直す。推論だけで上限を
 * 使い切って本文が出ないことがあるので（medium で実測）、やり直しは速度優先の設定にする。
 * それ以外は、スキーマに合わない出力を見せて直させる。
 */
async function retryMercuryStructured<Schema extends z.ZodType>(
  client: OpenAI,
  request: MercuryStructuredRequest<Schema>,
  previousOutput: string,
  truncated: boolean,
  previousUsage: unknown,
): Promise<MercuryStructuredResult<z.infer<Schema>>> {
  const body =
    truncated && request.maxOutputTokens
      ? buildRequestBody({
          ...request,
          maxOutputTokens: request.maxOutputTokens * 2,
          speed: "fast",
        })
      : buildRequestBody(request, previousOutput);
  const retry = await client.chat.completions.create(
    body as unknown as ChatCompletionCreateParamsNonStreaming,
    { signal: request.signal },
  );
  return {
    output_parsed: parseOrSalvage(request, retry.choices[0]?.message.content),
    usage: retry.usage ?? previousUsage,
  };
}

type MercuryStreamOutput = {
  buffer: string;
  usage: unknown;
  truncated: boolean;
};

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({ ok: false, error }),
  );
}

function unwrap<T>(settled: Settled<T>): T {
  if (settled.ok) {
    return settled.value;
  }
  throw settled.error;
}

/**
 * ストリームを読む。hedgeAfterMs がたっても本文が届かなければ 2 本目を並行して出し、
 * 先に本文が届いたほうだけを読み進め、もう一方は止める。onDelta を呼ぶのは読み進める
 * 1 本だけなので、途中経過が混ざることはない。
 */
async function readMercuryStream<Schema extends z.ZodType>(
  client: OpenAI,
  request: MercuryStructuredRequest<Schema>,
  onDelta: (buffer: string) => void,
): Promise<MercuryStreamOutput> {
  const body = {
    ...buildRequestBody(request),
    stream: true,
    stream_options: { include_usage: true },
  } as unknown as ChatCompletionCreateParamsStreaming;
  const race: {
    winner: number | null;
    primarySettled: boolean;
    backup: Promise<Settled<MercuryStreamOutput>> | null;
  } = { winner: null, primarySettled: false, backup: null };
  const controllers: AbortController[] = [];
  const abortAll = () => {
    for (const controller of controllers) {
      controller.abort();
    }
  };

  const runAttempt = async (index: number): Promise<MercuryStreamOutput> => {
    const controller = new AbortController();
    controllers[index] = controller;
    if (request.signal?.aborted) {
      controller.abort();
    }
    const stream = await client.chat.completions.create(body, {
      signal: controller.signal,
    });
    let buffer = "";
    let usage: unknown = undefined;
    let truncated = false;
    for await (const chunk of stream) {
      const choice = chunk.choices[0];
      const delta = choice?.delta?.content;
      if (delta) {
        if (race.winner === null) {
          race.winner = index;
          controllers.forEach((other, otherIndex) => {
            if (otherIndex !== index) {
              other.abort();
            }
          });
        }
        if (race.winner !== index) {
          // 先を越された。
          break;
        }
        buffer += delta;
        onDelta(buffer);
      }
      if (choice?.finish_reason === "length") {
        truncated = true;
      }
      if (chunk.usage) {
        usage = chunk.usage;
      }
    }
    return { buffer, usage, truncated };
  };

  request.signal?.addEventListener("abort", abortAll, { once: true });
  const hedgeTimer =
    request.hedgeAfterMs && request.hedgeAfterMs > 0
      ? setTimeout(() => {
          if (
            race.winner === null &&
            !race.primarySettled &&
            !request.signal?.aborted
          ) {
            race.backup = settle(runAttempt(1));
          }
        }, request.hedgeAfterMs)
      : null;
  try {
    const primary = await settle(runAttempt(0));
    race.primarySettled = true;
    if (race.winner === 0 || race.backup === null) {
      return unwrap(primary);
    }
    const backup = await race.backup;
    if (race.winner === 1) {
      return unwrap(backup);
    }
    // どちらも本文を出さずに終わった。
    if (primary.ok) {
      return primary.value;
    }
    return unwrap(backup.ok ? backup : primary);
  } finally {
    if (hedgeTimer !== null) {
      clearTimeout(hedgeTimer);
    }
    request.signal?.removeEventListener("abort", abortAll);
  }
}

/**
 * JSON 文字列をストリーミングで受け取りながら onDelta に累積バッファを渡す。
 * 拡散途中のテキスト（diffusing）は使わず、確定した差分だけを流す。
 */
export async function streamMercuryStructured<Schema extends z.ZodType>(
  request: MercuryStructuredRequest<Schema>,
  onDelta: (buffer: string) => void,
): Promise<MercuryStructuredResult<z.infer<Schema>>> {
  const client = createMercuryClient(request.env, {
    timeoutMs: request.timeoutMs,
  });
  const { buffer, usage, truncated } = await readMercuryStream(
    client,
    request,
    onDelta,
  );

  const parsed = parseOrSalvage(request, buffer);
  if (parsed !== null) {
    return { output_parsed: parsed, usage };
  }
  return retryMercuryStructured(client, request, buffer, truncated, usage);
}
