import type { TranscriptionCreateParamsNonStreaming } from "openai/resources/audio/transcriptions";

import { requireApiUser } from "@/lib/auth/server";
import { createOpenAIClient } from "@/lib/openai/client";
import { getServerEnv } from "@/lib/openai/env";
import {
  fileTranscriptionModel,
  japaneseInterviewTranscriptionPrompt,
  transcriptionLanguageOptions,
} from "@/lib/openai/transcription";
import { jsonError, toPublicError } from "@/lib/privacy/logging";
import { estimateAudioTokens } from "@/lib/tokens/ai-estimates";
import {
  createRequestIds,
  releaseAiTokenReservation,
  reserveAiTokens,
  settleAiTokens,
  TokenBalanceError,
} from "@/lib/tokens/service";

export const dynamic = "force-dynamic";

const maxAudioFileBytes = 12 * 1024 * 1024;

export async function POST(request: Request): Promise<Response> {
  const auth = await requireApiUser();
  if (!auth.ok) {
    return auth.response;
  }

  try {
    const formData = await request.formData();
    const audio = formData.get("audio");
    if (!(audio instanceof File)) {
      return jsonError("音声ファイルが送信されていません", 400);
    }
    const retry = formData.get("purpose") === "retry";
    if (audio.size > maxAudioFileBytes) {
      return jsonError("音声ファイルは12MB以下にしてください。", 413);
    }
    const env = getServerEnv();
    // リアルタイム専用のモデル（gpt-live-transcribe など）はファイルを受け付けないので、
    // OpenAI では gpt-transcribe を使う。
    const model =
      env.AI_PROVIDER === "openai"
        ? fileTranscriptionModel(env.TRANSCRIPTION_MODEL)
        : env.TRANSCRIPTION_MODEL;
    const { requestId, operationId } = createRequestIds(request);
    const estimate = estimateAudioTokens(audio);
    const reservation = await reserveAiTokens({
      userId: auth.user.id,
      requestId,
      operationId,
      feature: "transcribe-audio",
      provider: env.AI_PROVIDER,
      model,
      estimatedAmount: estimate.amount,
      metadata: { audioBytes: audio.size },
    });

    if (env.AI_MOCK_MODE) {
      await settleAiTokens(reservation, {
        audioSeconds: estimate.audioSeconds,
      });
      return Response.json({
        text: "モックモードでは実音声の文字起こしは行いません。手動入力を使用してください。",
      });
    }

    try {
      const client = createOpenAIClient();
      // グラスの面接画面が、リアルタイムの文字起こしで落ちた区切りをやり直すとき（retry）は
      // プロンプトを付けない。無音に近い音でプロンプトを文字にしてしまうことがあるため。
      // languages と keywords は SDK の型にまだないので、型を合わせて渡す。
      const transcription = await client.audio.transcriptions.create({
        file: audio,
        model,
        ...(env.AI_PROVIDER === "openai"
          ? transcriptionLanguageOptions(model)
          : { language: "ja" }),
        ...(retry ? {} : { prompt: japaneseInterviewTranscriptionPrompt }),
      } as TranscriptionCreateParamsNonStreaming);

      await settleAiTokens(reservation, {
        audioSeconds: estimate.audioSeconds,
      });
      return Response.json({ text: transcription.text ?? "" });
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
