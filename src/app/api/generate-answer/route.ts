import { zodTextFormat } from "openai/helpers/zod";

import { requireApiUser } from "@/lib/auth/server";
import { completeAnswerDraft } from "@/lib/ai/complete-answer-draft";
import { answerHedgeAfterMs, streamMercuryStructured } from "@/lib/ai/mercury";
import { createOpenAIClient } from "@/lib/openai/client";
import { getServerEnv } from "@/lib/openai/env";
import { extractPartialAnswer } from "@/lib/openai/partial-json";
import { encodeSse } from "@/lib/openai/sse";
import {
  buildAnswerInput,
  buildAnswerInstructions,
} from "@/lib/prompts/answer";
import { toPublicError } from "@/lib/privacy/logging";
import {
  type AnswerModelMode,
  answerDraftSchema,
  generateAnswerRequestSchema,
  type GenerateAnswerRequest,
  validateAnswerLength,
} from "@/lib/schemas/interview";
import { mockGenerateAnswer, streamMockAnswer } from "@/lib/test/mock-openai";
import { estimateGenerateAnswerTokens } from "@/lib/tokens/ai-estimates";
import { adjustTextReservationForModel } from "@/lib/tokens/model-rates";
import {
  createRequestIds,
  releaseAiTokenReservation,
  reserveAiTokens,
  settleAiTokens,
  TokenBalanceError,
} from "@/lib/tokens/service";
import { extractOpenAIUsage } from "@/lib/tokens/usage";

export const dynamic = "force-dynamic";

function resolveAnswerModel(
  env: ReturnType<typeof getServerEnv>,
  mode: AnswerModelMode | undefined,
): string {
  if (mode !== "fermi") {
    return env.FAST_ANSWER_MODEL;
  }
  if (env.TEXT_PROVIDER === "groq" || env.TEXT_PROVIDER === "mercury") {
    return env.ANSWER_MODEL;
  }
  return env.RESEARCH_MODEL;
}

function estimateReservedAnswerTokens(
  model: string,
  body: GenerateAnswerRequest,
): number {
  const estimatedAmount = estimateGenerateAnswerTokens(body);
  return adjustTextReservationForModel(model, estimatedAmount);
}

export async function POST(request: Request): Promise<Response> {
  const auth = await requireApiUser();
  if (!auth.ok) {
    return auth.response;
  }

  const parsed = generateAnswerRequestSchema.safeParse(await request.json());
  if (!parsed.success) {
    return Response.json(
      { error: "回答生成リクエストが不正です" },
      { status: 400 },
    );
  }

  const env = getServerEnv();
  const body = parsed.data;
  const model = resolveAnswerModel(env, body.answerModelMode);
  const { requestId, operationId } = createRequestIds(request);
  let reservation;

  try {
    reservation = await reserveAiTokens({
      userId: auth.user.id,
      requestId,
      operationId,
      feature: "generate-answer",
      provider: env.TEXT_PROVIDER,
      model,
      estimatedAmount: estimateReservedAnswerTokens(model, body),
    });
  } catch (error) {
    if (error instanceof TokenBalanceError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    return Response.json(
      { error: "トークン予約に失敗しました。" },
      { status: 500 },
    );
  }

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        controller.enqueue(encodeSse(event, data));
      };

      try {
        send("status", { message: "回答案を生成しています" });

        if (env.AI_MOCK_MODE) {
          const draft = mockGenerateAnswer(body);
          for await (const partial of streamMockAnswer(draft)) {
            send("partial", partial);
          }
          await settleAiTokens(reservation, {
            inputTokens: Math.ceil(JSON.stringify(body).length / 3),
            outputTokens: Math.ceil(draft.answer.length / 3),
          });
          send("done", {
            draft,
            length: validateAnswerLength(draft.answer, body.answerLengthTarget),
          });
          controller.close();
          return;
        }

        if (env.TEXT_PROVIDER === "mercury") {
          const result = await streamMercuryStructured(
            {
              env,
              model,
              instructions: buildAnswerInstructions(body.answerLanguage),
              input: buildAnswerInput(body),
              schema: answerDraftSchema,
              name: "answer_draft",
              // フェルミ推定は精度優先、通常回答は速度優先。
              speed: body.answerModelMode === "fermi" ? "standard" : "fast",
              // 面接中の回答案は、本文の出始めが止まったら 2 本目を並行して出す。
              hedgeAfterMs:
                body.answerModelMode === "fermi"
                  ? undefined
                  : answerHedgeAfterMs,
              // 付記の途中で出力が終わっても、本文が揃っていれば出し直さない。
              salvage: completeAnswerDraft,
              signal: request.signal,
            },
            (buffer) => send("partial", extractPartialAnswer(buffer)),
          );
          if (!result.output_parsed) {
            throw new Error("回答案の解析に失敗しました");
          }
          const draft = result.output_parsed;
          await settleAiTokens(reservation, extractOpenAIUsage(result));
          send("done", {
            draft,
            length: validateAnswerLength(draft.answer, body.answerLengthTarget),
          });
          controller.close();
          return;
        }

        const client = createOpenAIClient();
        const responseStream = client.responses.stream(
          {
            model,
            instructions: buildAnswerInstructions(body.answerLanguage),
            input: buildAnswerInput(body),
            ...(env.AI_PROVIDER === "openai" &&
            !env.OPENAI_BASE_URL &&
            model === "gpt-5.6-luna"
              ? { reasoning: { effort: "none" as const } }
              : {}),
            text: {
              format: zodTextFormat(answerDraftSchema, "answer_draft"),
              ...(env.AI_PROVIDER === "openai"
                ? { verbosity: "low" as const }
                : {}),
            },
            store: false,
          },
          { signal: request.signal },
        );

        let buffer = "";
        for await (const event of responseStream) {
          if (event.type === "response.output_text.delta") {
            buffer += event.delta;
            send("partial", extractPartialAnswer(buffer));
          }
        }

        const finalResponse = await responseStream.finalResponse();
        const draft =
          finalResponse.output_parsed ??
          answerDraftSchema.parse(JSON.parse(buffer));
        await settleAiTokens(reservation, extractOpenAIUsage(finalResponse));
        send("done", {
          draft,
          length: validateAnswerLength(draft.answer, body.answerLengthTarget),
        });
        controller.close();
      } catch (error) {
        await releaseAiTokenReservation(reservation, "stream_failed");
        send("error", { error: toPublicError(error) });
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "text/event-stream; charset=utf-8",
      Connection: "keep-alive",
    },
  });
}
