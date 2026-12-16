import { zodTextFormat } from "openai/helpers/zod";

import { requireApiUser } from "@/lib/auth/server";
import { createOpenAIClient } from "@/lib/openai/client";
import { getServerEnv, type ServerEnv } from "@/lib/openai/env";
import { fastReasoningOptions } from "@/lib/openai/model-options";
import { extractQuestionDecision } from "@/lib/openai/partial-json";
import { encodeSse } from "@/lib/openai/sse";
import {
  QUESTION_CLASSIFIER_INSTRUCTIONS,
  buildQuestionClassifierInput,
} from "@/lib/prompts/classifier";
import { jsonError, toPublicError } from "@/lib/privacy/logging";
import {
  classifyQuestionRequestSchema,
  type ClassifyQuestionRequest,
  questionClassificationSchema,
} from "@/lib/schemas/interview";
import { mockClassifyQuestion } from "@/lib/test/mock-openai";
import { estimateClassifyTokens } from "@/lib/tokens/ai-estimates";
import { adjustTextReservationForModel } from "@/lib/tokens/model-rates";
import {
  createRequestIds,
  releaseAiTokenReservation,
  reserveAiTokens,
  settleAiTokens,
  TokenBalanceError,
  type TokenReservation,
} from "@/lib/tokens/service";
import { extractOpenAIUsage } from "@/lib/tokens/usage";

export const dynamic = "force-dynamic";

function classifierRequest(env: ServerEnv, body: ClassifyQuestionRequest) {
  return {
    model: env.CLASSIFIER_MODEL,
    instructions: QUESTION_CLASSIFIER_INSTRUCTIONS,
    input: buildQuestionClassifierInput(body),
    ...fastReasoningOptions(env, env.CLASSIFIER_MODEL),
    text: {
      format: zodTextFormat(
        questionClassificationSchema,
        "question_classification",
      ),
    },
    store: false,
  };
}

/**
 * 判定を途中経過つきで返す。質問かどうかと質問の文は出力の先頭にあるので、分類や理由が
 * 出終わるのを待たずに decision として送る（実測で、全体が返るより 0.2〜0.5 秒早い）。
 * グラスの面接画面は、これを受けた時点で回答案を表示する。
 */
function streamClassification(
  request: Request,
  env: ServerEnv,
  body: ClassifyQuestionRequest,
  reservation: TokenReservation,
): Response {
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        try {
          controller.enqueue(encodeSse(event, data));
        } catch {
          // 受け手が先に切断していたら、送らない。
        }
      };

      try {
        const responseStream = createOpenAIClient().responses.stream(
          classifierRequest(env, body),
          { signal: request.signal },
        );
        let buffer = "";
        let decided = false;
        for await (const event of responseStream) {
          if (event.type !== "response.output_text.delta") {
            continue;
          }
          buffer += event.delta;
          if (decided) {
            continue;
          }
          const decision = extractQuestionDecision(buffer);
          if (decision) {
            decided = true;
            send("decision", decision);
          }
        }

        const finalResponse = await responseStream.finalResponse();
        const classification =
          finalResponse.output_parsed ??
          questionClassificationSchema.parse(JSON.parse(buffer));
        await settleAiTokens(reservation, extractOpenAIUsage(finalResponse));
        send("done", classification);
      } catch (error) {
        await releaseAiTokenReservation(reservation, "stream_failed").catch(
          () => undefined,
        );
        send("error", { error: toPublicError(error) });
      } finally {
        try {
          controller.close();
        } catch {
          // すでに閉じている。
        }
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

export async function POST(request: Request): Promise<Response> {
  const auth = await requireApiUser();
  if (!auth.ok) {
    return auth.response;
  }

  try {
    const body = classifyQuestionRequestSchema.parse(await request.json());
    const env = getServerEnv();

    if (body.speaker === "local") {
      return Response.json(mockClassifyQuestion(body));
    }

    const { requestId, operationId } = createRequestIds(request);
    const reservation = await reserveAiTokens({
      userId: auth.user.id,
      requestId,
      operationId,
      feature: "classify-question",
      provider: env.AI_PROVIDER,
      model: env.CLASSIFIER_MODEL,
      estimatedAmount: adjustTextReservationForModel(
        env.CLASSIFIER_MODEL,
        estimateClassifyTokens(body),
      ),
    });

    if (env.AI_MOCK_MODE) {
      await settleAiTokens(reservation, {
        inputTokens: Math.ceil(body.transcript.length / 3),
        outputTokens: 80,
      });
      return Response.json(mockClassifyQuestion(body));
    }

    // 受け手が text/event-stream を求めたときだけ、途中経過つきで返す。
    if ((request.headers.get("accept") ?? "").includes("text/event-stream")) {
      return streamClassification(request, env, body, reservation);
    }

    try {
      const response = await createOpenAIClient().responses.parse(
        classifierRequest(env, body),
        { signal: request.signal },
      );

      if (!response.output_parsed) {
        await releaseAiTokenReservation(reservation, "parse_failed");
        return jsonError("質問判定の解析に失敗しました", 502);
      }

      await settleAiTokens(reservation, extractOpenAIUsage(response));
      return Response.json(response.output_parsed);
    } catch (error) {
      await releaseAiTokenReservation(reservation, "api_failed");
      throw error;
    }
  } catch (error) {
    if (error instanceof TokenBalanceError) {
      return jsonError(error.message, error.status);
    }
    return jsonError(toPublicError(error), 400);
  }
}
