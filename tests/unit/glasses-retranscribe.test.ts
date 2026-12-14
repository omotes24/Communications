import { afterEach, describe, expect, it, vi } from "vitest";

import {
  encodeWav,
  readsAsQuestion,
  retranscribe,
  retryReason,
  shouldRetryTranscript,
  shouldUseRetriedText,
} from "@/lib/glasses/retranscribe";

describe("retrying a dropped transcript", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("retries only when a long stretch of voice came back as too few words", () => {
    // 声が 6 秒あったのに「ありがとうございます。」だけ（質問の部分が落ちた）。
    expect(shouldRetryTranscript("ありがとうございます。", 6)).toBe(true);
    expect(shouldRetryTranscript("", 2)).toBe(true);
    // 声の長さに見合う文字がある。
    expect(
      shouldRetryTranscript(
        "では最後に何か聞きたいことはありますか。なければ伝えたいことでもいいですよ。",
        6,
      ),
    ).toBe(false);
    // 短い区切り（相づち）はやり直さない。
    expect(shouldRetryTranscript("", 0.8)).toBe(false);
  });

  it("listens again when a long stretch of voice did not read as a question", () => {
    // 文字起こしが崩れて、質問の形にならなかった（実際の面接動画で起きた文）。
    const garbled =
      "ねさんだと思います。ではですね今回トータル健康の方をいただいているんですけれども";
    expect(readsAsQuestion(garbled)).toBe(false);
    expect(retryReason(garbled, 9)).toBe("not-question");
    // 質問として拾えた区切りと、短い相づちは聞き直さない。
    expect(
      retryReason("きっかけとかあれば教えていただけますか？", 4),
    ).toBeNull();
    expect(retryReason("はい、ありがとうございます。", 1.2)).toBeNull();
    expect(retryReason("", 3)).toBe("dropped");
  });

  it("uses the second hearing only when it helps", () => {
    const question =
      "今回御社に応募いただいたきっかけとかあれば教えていただけますか？";
    expect(
      shouldUseRetriedText("ねさんだと思います。", question, "not-question"),
    ).toBe(true);
    // 質問として読めないなら、言い回しが違っても入れ替えない。
    expect(
      shouldUseRetriedText(
        "ありがとうございます。それでは次に進みます。",
        "ありがとうございます。では次に進みますね。",
        "not-question",
      ),
    ).toBe(false);
    // 落ちた区切りは、文字が増えれば使う。
    expect(
      shouldUseRetriedText(
        "",
        "ありがとうございます。では次に進みますね。",
        "dropped",
      ),
    ).toBe(true);
    expect(shouldUseRetriedText("", "", "dropped")).toBe(false);
  });

  it("wraps PCM16 in a 16kHz mono WAV header", () => {
    const pcm = new Uint8Array([1, 2, 3, 4]);
    const wav = encodeWav(pcm);
    const text = (from: number, to: number) =>
      String.fromCharCode(...wav.slice(from, to));
    const view = new DataView(wav.buffer);
    expect(text(0, 4)).toBe("RIFF");
    expect(text(8, 12)).toBe("WAVE");
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(40, true)).toBe(4);
    expect(Array.from(wav.slice(44))).toEqual([1, 2, 3, 4]);
  });

  it("sends the audio for a retry and returns the text, or null on failure", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ text: " 志望動機を教えてください。 " }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(new Response("error", { status: 500 }));
    await expect(retranscribe(new Uint8Array(3200))).resolves.toBe(
      "志望動機を教えてください。",
    );
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/transcribe-audio");
    expect((init?.body as FormData).get("purpose")).toBe("retry");
    expect((init?.body as FormData).get("audio")).toBeInstanceOf(File);
    await expect(retranscribe(new Uint8Array(3200))).resolves.toBeNull();
  });
});
