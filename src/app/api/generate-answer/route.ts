import { zodTextFormat } from "openai/helpers/zod";

import { requireApiUser } from "@/lib/auth/server";
import { createOpenAIClient } from "@/lib/openai/client";
import { getServerEnv } from "@/lib/openai/env";
import {
  answerServiceTierOptions,
  fastReasoningOptions,
} from "@/lib/openai/model-options";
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
  answerFirstDraftSchema,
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
  return env.AI_PROVIDER === "groq" ? env.ANSWER_MODEL : env.RESEARCH_MODEL;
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
      provider: env.AI_PROVIDER,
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
        try {
          controller.enqueue(encodeSse(event, data));
        } catch {
          // 受け手が先に切断していたら、送らない。
        }
      };
      const close = () => {
        try {
          controller.close();
        } catch {
          // すでに閉じている。
        }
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
          close();
          return;
        }

        // 項目の中身は同じで、書く順番だけを選ぶ。
        const draftSchema =
          body.draftOrder === "answer-first"
            ? answerFirstDraftSchema
            : answerDraftSchema;
        const client = createOpenAIClient();
        const responseStream = client.responses.stream(
          {
            model,
            instructions: buildAnswerInstructions(body.answerLanguage),
            input: buildAnswerInput(body),
            ...fastReasoningOptions(env, model),
            ...answerServiceTierOptions(env),
            text: {
              format: zodTextFormat(draftSchema, "answer_draft"),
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
        close();
      } catch (error) {
        await releaseAiTokenReservation(reservation, "stream_failed").catch(
          () => undefined,
        );
        send("error", { error: toPublicError(error) });
        close();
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
