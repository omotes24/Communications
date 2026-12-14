import { zodTextFormat } from "openai/helpers/zod";
import { z } from "zod";

import { requireApiUser } from "@/lib/auth/server";
import { generateMercuryStructured } from "@/lib/ai/mercury";
import { createOpenAIClient } from "@/lib/openai/client";
import { getServerEnv } from "@/lib/openai/env";
import {
  buildInterviewLearningInstructions,
  buildInterviewLearningInput,
} from "@/lib/prompts/interview-learning";
import { jsonError, toPublicError } from "@/lib/privacy/logging";
import {
  learnInterviewContextOutputSchema,
  learnInterviewContextRequestSchema,
} from "@/lib/schemas/interview";
import {
  estimateLearningTokens,
  INTERVIEW_LEARNING_OUTPUT_TOKEN_LIMIT,
} from "@/lib/tokens/ai-estimates";
import {
  createRequestIds,
  releaseAiTokenReservation,
  reserveAiTokens,
  settleAiTokens,
  TokenBalanceError,
} from "@/lib/tokens/service";
import { extractOpenAIUsage } from "@/lib/tokens/usage";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

const gatewayLearningOutputSchema = z.object({
  brief: z.string(),
  keyPoints: z
    .union([z.array(z.string()), z.string()])
    .transform((value) => (Array.isArray(value) ? value : [value])),
  caution: z
    .union([z.string(), z.array(z.string()), z.null()])
    .transform((value) => (Array.isArray(value) ? value.join("\n") : value)),
});

export async function POST(request: Request): Promise<Response> {
  const auth = await requireApiUser();
  if (!auth.ok) {
    return auth.response;
  }

  try {
    const body = learnInterviewContextRequestSchema.parse(await request.json());
    const env = getServerEnv();
    const model = env.INTERVIEW_LEARNING_MODEL;
    const { requestId, operationId } = createRequestIds(request);
    const reservation = await reserveAiTokens({
      userId: auth.user.id,
      requestId,
      operationId,
      feature: "learn-interview-context",
      provider: env.TEXT_PROVIDER,
      model,
      estimatedAmount: estimateLearningTokens(body),
    });

    if (env.AI_MOCK_MODE) {
      await settleAiTokens(reservation, {
        inputTokens: 400,
        outputTokens: 260,
      });
      if (body.learningLanguage === "en") {
        return Response.json({
          brief:
            "Use the SatoFC field implementation experience as the main storyline: the user did not stop at research, but translated technology into a tool that could support real decisions in the field. Connect this to the target role through problem discovery, stakeholder coordination, safe AI design, and continuous operational improvement.",
          keyPoints: [
            "End-to-end experience from stakeholder interviews to development, deployment, and operational improvement",
            "Safety-oriented AI design that rejects unknown species as Unknown instead of forcing a false label",
            "Consensus-building experience that clarified local government concerns and led to field validation support",
          ],
          caution:
            "Only refer to company programs, assignments, or hiring details that are present in the registered company information.",
        });
      }
      return Response.json({
        brief:
          "SatoFCの現場実装経験を中心に、技術を研究で終わらせず現場の意思決定に使える形へ変換した点を軸に回答する。企業・志望コースに対しては、課題ヒアリング、関係者調整、安全なAI設計、継続運用を見据えた改善経験を接続する。",
        keyPoints: [
          "SatoFCでのヒアリングから開発・デプロイ・運用改善までの一貫経験",
          "未知種をUnknownとして棄却する安全性重視のAI設計",
          "自治体の不安を整理し、実証協力につなげた合意形成経験",
        ],
        caution:
          "企業側の具体的な制度や配属内容は、調査で確認できた範囲だけに留める。",
      });
    }

    try {
      if (env.TEXT_PROVIDER === "mercury") {
        const response = await generateMercuryStructured({
          env,
          model,
          instructions: buildInterviewLearningInstructions(
            body.learningLanguage,
          ),
          input: buildInterviewLearningInput(body),
          maxOutputTokens: INTERVIEW_LEARNING_OUTPUT_TOKEN_LIMIT,
          schema: learnInterviewContextOutputSchema,
          name: "interview_learning",
          signal: request.signal,
        });
        if (!response.output_parsed) {
          await releaseAiTokenReservation(reservation, "parse_failed");
          return jsonError("面接前学習メモの解析に失敗しました", 502);
        }
        await settleAiTokens(reservation, extractOpenAIUsage(response));
        return Response.json(response.output_parsed);
      }

      const client = createOpenAIClient();
      if (env.OPENAI_BASE_URL) {
        const response = await client.chat.completions.create(
          {
            model,
            messages: [
              {
                role: "system",
                content: `${buildInterviewLearningInstructions(
                  body.learningLanguage,
                )}\n\nReturn only JSON with this shape: {"brief": string, "keyPoints": string[], "caution": string | null}.`,
              },
              {
                role: "user",
                content: buildInterviewLearningInput(body),
              },
            ],
            max_completion_tokens: INTERVIEW_LEARNING_OUTPUT_TOKEN_LIMIT,
          },
          { signal: request.signal },
        );
        const content = response.choices[0]?.message.content;
        if (!content) {
          await releaseAiTokenReservation(reservation, "empty_response");
          return jsonError("面接前学習メモの生成に失敗しました", 502);
        }
        const parsed = gatewayLearningOutputSchema.parse(
          extractJsonObject(content),
        );
        await settleAiTokens(reservation, extractOpenAIUsage(response));
        return Response.json(parsed);
      }

      // responses.parse は、出力が上限で切れると JSON.parse の例外（Unterminated string in
      // JSON …）をそのまま投げる。create で受けて、切れていたら上限を 2 倍にして 1 回だけやり直す。
      const requestLearning = (maxOutputTokens: number) =>
        client.responses.create(
          {
            model,
            instructions: buildInterviewLearningInstructions(
              body.learningLanguage,
            ),
            input: buildInterviewLearningInput(body),
            max_output_tokens: maxOutputTokens,
            text: {
              format: zodTextFormat(
                learnInterviewContextOutputSchema,
                "interview_learning",
              ),
            },
            store: false,
          },
          { signal: request.signal },
        );
      let response = await requestLearning(
        INTERVIEW_LEARNING_OUTPUT_TOKEN_LIMIT,
      );
      let learned = parseLearningOutput(response.output_text);
      if (learned === null && response.status === "incomplete") {
        response = await requestLearning(
          INTERVIEW_LEARNING_OUTPUT_TOKEN_LIMIT * 2,
        );
        learned = parseLearningOutput(response.output_text);
      }

      if (!learned) {
        await releaseAiTokenReservation(reservation, "parse_failed");
        return jsonError("面接前学習メモの解析に失敗しました", 502);
      }

      await settleAiTokens(reservation, extractOpenAIUsage(response));
      return Response.json(learned);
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

/** 途中で切れた出力は JSON が閉じていないので、読めなければ null を返す。 */
function parseLearningOutput(
  text: string,
): z.infer<typeof learnInterviewContextOutputSchema> | null {
  try {
    const result = learnInterviewContextOutputSchema.safeParse(
      JSON.parse(text),
    );
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function extractJsonObject(content: string): unknown {
  const trimmed = content.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced?.[1]) {
      return JSON.parse(fenced[1].trim());
    }
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new Error("JSON形式の学習結果を読み取れませんでした");
  }
}
