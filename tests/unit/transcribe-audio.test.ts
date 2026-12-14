import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { POST } from "@/app/api/transcribe-audio/route";
import { resetTestTokenState } from "@/lib/tokens/service";

const transcriptionCreate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/openai/client", () => ({
  createOpenAIClient: () => ({
    audio: { transcriptions: { create: transcriptionCreate } },
  }),
}));

const testUserId = "00000000-0000-4000-8000-000000000099";
const maxAudioFileBytes = 12 * 1024 * 1024;

function buildAudioRequest(size: number, purpose?: string): Request {
  const audio = new File(["audio"], "interview.webm", {
    type: "audio/webm",
  });
  Object.defineProperty(audio, "size", { value: size });

  const request = new Request("http://localhost/api/transcribe-audio", {
    method: "POST",
  });
  Object.defineProperty(request, "formData", {
    value: async () =>
      ({
        get: (key: string) =>
          key === "audio"
            ? audio
            : key === "purpose"
              ? (purpose ?? null)
              : null,
      }) as FormData,
  });
  return request;
}

describe("transcribe audio route", () => {
  beforeEach(() => {
    process.env.AI_MOCK_MODE = "true";
    process.env.TEST_AUTH_USER_ID = testUserId;
    process.env.TOKEN_TEST_MODE = "true";
    resetTestTokenState(testUserId, 100000);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    transcriptionCreate.mockReset();
  });

  it("rejects audio larger than the 12MB upload ceiling before token use", async () => {
    resetTestTokenState(testUserId, 0);

    const response = await POST(buildAudioRequest(maxAudioFileBytes + 1));

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({
      error: "音声ファイルは12MB以下にしてください。",
    });
  });

  it("accepts audio at the 12MB upload ceiling", async () => {
    const response = await POST(buildAudioRequest(maxAudioFileBytes));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      text: expect.stringContaining("モックモード"),
    });
  });

  it("redoes a transcript the glasses dropped with gpt-transcribe and no prompt", async () => {
    vi.stubEnv("AI_MOCK_MODE", "false");
    vi.stubEnv("AI_PROVIDER", "openai");
    transcriptionCreate.mockResolvedValue({
      text: "志望動機を教えてください。",
    });

    const response = await POST(buildAudioRequest(64_000, "retry"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      text: "志望動機を教えてください。",
    });
    const params = transcriptionCreate.mock.calls[0][0];
    expect(params).toMatchObject({
      model: "gpt-transcribe",
      languages: ["ja"],
      keywords: expect.arrayContaining(["志望動機", "自己PR"]),
    });
    expect(params).not.toHaveProperty("prompt");
  });
});
