import { requireApiUser } from "@/lib/auth/server";
import { getServerEnv, assertOpenAIKey } from "@/lib/openai/env";
import {
  acceptsTranscriptionDelay,
  japaneseInterviewTranscriptionPrompt,
  transcriptionLanguageOptions,
} from "@/lib/openai/transcription";
import { isRealtimeTranscriptionDelay } from "@/lib/openai/transcription-delay";
import { jsonError, toPublicError } from "@/lib/privacy/logging";
import { estimateRealtimeSessionTokens } from "@/lib/tokens/ai-estimates";
import {
  createRequestIds,
  releaseAiTokenReservation,
  reserveAiTokens,
  settleAiTokens,
  TokenBalanceError,
} from "@/lib/tokens/service";

export const dynamic = "force-dynamic";

/**
 * prompt を受け付けなかった文字起こしモデル（gpt-realtime-whisper は 400 を返す）。
 * 一度分かったら最初から prompt なしで作り、毎回の 1 往復（0.3〜0.9 秒）を省く。
 */
const modelsWithoutPrompt = new Set<string>();

const noiseReductionModes = ["off", "near_field", "far_field"] as const;
type NoiseReductionMode = (typeof noiseReductionModes)[number];

/**
 * 呼び出し側が選べる設定。noiseReduction は、グラスの面接画面が "off" を指定する。
 * far_field の雑音抑制は、近くで大きな声（グラスをかけている本人）が入ったあと、遠くの
 * 小さな声（相手）を消してしまい、文字起こしが空で返る（実 API で再現して確認）。
 */
async function readRequestedOptions(request: Request): Promise<{
  transcriptionDelay: string | null;
  noiseReduction: NoiseReductionMode | null;
}> {
  const body = (await request.json().catch(() => null)) as {
    transcriptionDelay?: unknown;
    noiseReduction?: unknown;
  } | null;
  const requestedDelay = body?.transcriptionDelay;
  const requestedNoiseReduction = noiseReductionModes.find(
    (mode) => mode === body?.noiseReduction,
  );
  return {
    transcriptionDelay: isRealtimeTranscriptionDelay(requestedDelay)
      ? requestedDelay
      : null,
    noiseReduction: requestedNoiseReduction ?? null,
  };
}

export async function POST(request: Request): Promise<Response> {
  const auth = await requireApiUser();
  if (!auth.ok) {
    return auth.response;
  }

  try {
    const env = getServerEnv();
    const requested = await readRequestedOptions(request);
    const requestedTranscriptionDelay = requested.transcriptionDelay;
    const reservedSeconds = Number(
      process.env.APP_REALTIME_SESSION_RESERVATION_SECONDS ?? 180,
    );
    const transcriptionConfig = {
      model: env.TRANSCRIPTION_MODEL,
      ...transcriptionLanguageOptions(env.TRANSCRIPTION_MODEL),
      ...(acceptsTranscriptionDelay(env.TRANSCRIPTION_MODEL)
        ? {
            delay:
              requestedTranscriptionDelay ?? env.OPENAI_TRANSCRIPTION_DELAY,
          }
        : {}),
    };
    const noiseReduction =
      requested.noiseReduction ?? env.OPENAI_AUDIO_NOISE_REDUCTION;
    const noiseReductionConfig =
      noiseReduction === "off" ? null : { type: noiseReduction };
    const { requestId, operationId } = createRequestIds(request);
    const reservation = await reserveAiTokens({
      userId: auth.user.id,
      requestId,
      operationId,
      feature: "realtime-session",
      provider: env.AI_PROVIDER,
      model: env.TRANSCRIPTION_MODEL,
      estimatedAmount: estimateRealtimeSessionTokens(reservedSeconds),
    });

    if (env.AI_MOCK_MODE) {
      await settleAiTokens(reservation, { audioSeconds: reservedSeconds });
      return Response.json({
        value: "mock-ephemeral-token",
        model: env.TRANSCRIPTION_MODEL,
        provider: env.AI_PROVIDER,
        reservationExpiresAt: reservation.expiresAt,
        reservationSeconds: reservedSeconds,
      });
    }

    if (env.AI_PROVIDER === "groq") {
      await settleAiTokens(reservation, { audioSeconds: reservedSeconds });
      return Response.json({
        value: "groq-chunked-transcription",
        model: env.TRANSCRIPTION_MODEL,
        provider: "groq",
        reservationExpiresAt: reservation.expiresAt,
        reservationSeconds: reservedSeconds,
      });
    }

    try {
      const createClientSecret = (options: { includePrompt: boolean }) =>
        fetch("https://api.openai.com/v1/realtime/client_secrets", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${assertOpenAIKey(env)}`,
            "Content-Type": "application/json",
            "OpenAI-Safety-Identifier": "local-interview-assistant",
          },
          body: JSON.stringify({
            expires_after: {
              anchor: "created_at",
              seconds: Math.max(10, Math.min(reservedSeconds, 7200)),
            },
            session: {
              type: "transcription",
              audio: {
                input: {
                  noise_reduction: noiseReductionConfig,
                  transcription: {
                    ...transcriptionConfig,
                    ...(options.includePrompt
                      ? { prompt: japaneseInterviewTranscriptionPrompt }
                      : {}),
                  },
                  turn_detection: null,
                },
              },
            },
          }),
        });
      const tryPrompt = !modelsWithoutPrompt.has(env.TRANSCRIPTION_MODEL);
      let response = await createClientSecret({ includePrompt: tryPrompt });
      if (!response.ok && tryPrompt) {
        response = await createClientSecret({ includePrompt: false });
        if (response.ok) {
          modelsWithoutPrompt.add(env.TRANSCRIPTION_MODEL);
        }
      }

      if (!response.ok) {
        await releaseAiTokenReservation(reservation, "realtime_failed");
        return jsonError("Realtime セッションの作成に失敗しました", 502);
      }

      await settleAiTokens(reservation, { audioSeconds: reservedSeconds });
      return Response.json({
        ...(await response.json()),
        reservationExpiresAt: reservation.expiresAt,
        reservationSeconds: reservedSeconds,
      });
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
