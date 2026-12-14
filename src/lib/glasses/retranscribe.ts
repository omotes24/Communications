/**
 * リアルタイムの文字起こしで落ちた区切りや、質問として拾えなかった区切りを、音声ファイル
 * として送ってやり直す（/api/transcribe-audio。gpt-transcribe と面接の頻出語で聞き直す）。
 *
 * 面接官の声は小さく、残響や BGM が重なると、リアルタイムの文字起こしが区切りの一部や
 * 全部を落としたり、崩したりする（実際の面接動画で、質問の部分が空で返ったり、
 * 「きっかけとかあれば教えていただけますか」が別の文になったりした）。
 */
import {
  extractLikelyInterviewQuestion,
  isSubmittableTranscript,
  looksCompleteInterviewQuestion,
  looksLikeInterviewQuestion,
  normalizeTranscriptForSubmit,
} from "@/components/audio/transcript-auto-submit";

const sampleRate = 16_000;

/** やり直しを試す区切りの、声の長さの下限（秒）。 */
export const retryMinSpeechSeconds = 1.2;
/** 声 1 秒あたりの文字数がこれより少なければ、文字起こしが落ちたとみなす。 */
const retryCharsPerSecond = 2.5;
/** 質問として拾えなかった区切りを聞き直す、声の長さの下限（秒）。短い相づちは聞き直さない。 */
const secondChanceMinSpeechSeconds = 1.5;
/** やり直しを待つ上限。遅すぎる結果は使わない。 */
const retryTimeoutMs = 8_000;

/** 声の長さに比べて文字が少なすぎる（文字起こしが落ちた）か。 */
export function shouldRetryTranscript(
  text: string,
  speechSeconds: number,
): boolean {
  if (!(speechSeconds >= retryMinSpeechSeconds)) {
    return false;
  }
  const chars = text.replace(/[\s　、。,.!！?？]/g, "").length;
  return chars < speechSeconds * retryCharsPerSecond;
}

/** 文字起こしが質問として拾える形か（グラスの面接画面の質問の検知と同じ判定）。 */
export function readsAsQuestion(text: string): boolean {
  const question = extractLikelyInterviewQuestion(
    normalizeTranscriptForSubmit(text),
  );
  return (
    isSubmittableTranscript(question) &&
    looksLikeInterviewQuestion(question) &&
    looksCompleteInterviewQuestion(question)
  );
}

/** 聞き直す理由。dropped は文字が落ちた区切り、not-question は質問として拾えなかった区切り。 */
export type RetryReason = "dropped" | "not-question";

export function retryReason(
  text: string,
  speechSeconds: number,
): RetryReason | null {
  if (shouldRetryTranscript(text, speechSeconds)) {
    return "dropped";
  }
  if (speechSeconds >= secondChanceMinSpeechSeconds && !readsAsQuestion(text)) {
    return "not-question";
  }
  return null;
}

/**
 * 聞き直した文字を使うか。質問として読めるようになったら使う。落ちた区切りは、文字が
 * 増えたときも使う。質問として拾えなかった区切りは、質問として読めないなら元のままにする
 * （画面の文が入れ替わるだけになるため）。
 */
export function shouldUseRetriedText(
  before: string,
  after: string,
  reason: RetryReason,
): boolean {
  if (!after) {
    return false;
  }
  if (readsAsQuestion(after) && !readsAsQuestion(before)) {
    return true;
  }
  return reason === "dropped" && after.length > before.length + 3;
}

/** PCM16（16kHz・モノラル）を WAV にする。 */
export function encodeWav(pcm: Uint8Array): Uint8Array<ArrayBuffer> {
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const writeText = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1) {
      view.setUint8(offset + index, text.charCodeAt(index));
    }
  };
  writeText(0, "RIFF");
  view.setUint32(4, 36 + pcm.length, true);
  writeText(8, "WAVE");
  writeText(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeText(36, "data");
  view.setUint32(40, pcm.length, true);
  const wav = new Uint8Array(44 + pcm.length);
  wav.set(new Uint8Array(header), 0);
  wav.set(pcm, 44);
  return wav;
}

/** 区切りの音声を送り直して文字にする。失敗したとき、時間内に返らないときは null。 */
export async function retranscribe(pcm: Uint8Array): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), retryTimeoutMs);
  try {
    const form = new FormData();
    form.append(
      "audio",
      new File([encodeWav(pcm)], "utterance.wav", { type: "audio/wav" }),
    );
    form.append("purpose", "retry");
    const response = await fetch("/api/transcribe-audio", {
      method: "POST",
      body: form,
      signal: controller.signal,
    });
    if (!response.ok) {
      return null;
    }
    const data = (await response.json().catch(() => null)) as {
      text?: unknown;
    } | null;
    return typeof data?.text === "string" ? data.text.trim() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
