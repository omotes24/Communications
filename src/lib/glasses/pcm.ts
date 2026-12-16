/** Even G2 のマイク音声は 16kHz・モノラル・符号付き 16bit（リトルエンディアン）。 */
export const GLASSES_PCM_SAMPLE_RATE = 16_000;

/**
 * PCM16 のバイト列を -1..1 の Float32 に直す。
 * 奇数バイトで切れたフレームは端数を carry として返し、次のフレームの先頭につなぐ。
 */
export function pcm16BytesToFloat32(
  bytes: Uint8Array,
  carry: number | null = null,
): { samples: Float32Array; carry: number | null } {
  const offset = carry === null ? 0 : 1;
  const total = bytes.length + offset;
  const sampleCount = Math.floor(total / 2);
  const samples = new Float32Array(sampleCount);
  const byteAt = (index: number) =>
    offset === 1
      ? index === 0
        ? (carry as number)
        : bytes[index - 1]
      : bytes[index];

  for (let index = 0; index < sampleCount; index += 1) {
    const low = byteAt(index * 2);
    const high = byteAt(index * 2 + 1);
    const value = (high << 8) | low;
    samples[index] = (value >= 0x8000 ? value - 0x10000 : value) / 0x8000;
  }
  return {
    samples,
    carry: total % 2 === 1 ? byteAt(total - 1) : null,
  };
}

/**
 * フレームをまたいで途切れない、線形補間のサンプリングレート変換。
 * フレームごとに独立して変換すると、つなぎ目で波形が段になって雑音が乗るので、
 * 直前のフレームの最後のサンプルと、次に出すサンプルの位置を持ち越す。
 */
export class LinearResampler {
  private previous = 0;
  // 次に出すサンプルの位置。0 が previous、1 がこれから渡すフレームの先頭。
  private position = 1;
  private primed = false;

  constructor(
    private readonly fromRate: number,
    private readonly toRate: number,
  ) {}

  process(input: Float32Array): Float32Array {
    if (this.fromRate === this.toRate || input.length === 0) {
      return input;
    }
    if (!this.primed) {
      this.previous = input[0];
      this.primed = true;
    }
    const step = this.fromRate / this.toRate;
    const limit = input.length;
    const count =
      this.position > limit
        ? 0
        : Math.floor((limit - this.position) / step + 1e-9) + 1;
    const output = new Float32Array(count);
    let position = this.position;
    for (let index = 0; index < count; index += 1) {
      const left = Math.min(limit, Math.floor(position + 1e-9));
      const fraction = Math.max(0, position - left);
      const start = left === 0 ? this.previous : input[left - 1];
      const end = left >= limit ? start : input[left];
      output[index] = start + (end - start) * fraction;
      position += step;
    }
    this.previous = input[limit - 1];
    this.position = position - limit;
    return output;
  }
}

/** 0..1 の音量（二乗平均平方根）。スマホ画面の入力レベル表示に使う。 */
export function rmsLevel(samples: Float32Array): number {
  if (samples.length === 0) {
    return 0;
  }
  let sum = 0;
  for (let index = 0; index < samples.length; index += 1) {
    sum += samples[index] * samples[index];
  }
  return Math.sqrt(sum / samples.length);
}

/** PCM16 のバイト列の音量（0..1 の二乗平均平方根）。波形に直さずに求める。 */
export function pcm16RmsLevel(bytes: Uint8Array): number {
  const count = bytes.length >> 1;
  if (count === 0) {
    return 0;
  }
  let sum = 0;
  for (let index = 0; index < count; index += 1) {
    const value = (bytes[index * 2 + 1] << 8) | bytes[index * 2];
    const sample = value >= 0x8000 ? value - 0x10000 : value;
    sum += sample * sample;
  }
  return Math.sqrt(sum / count) / 0x8000;
}

export function pcm16DurationSeconds(
  byteLength: number,
  sampleRate = GLASSES_PCM_SAMPLE_RATE,
): number {
  return byteLength / 2 / sampleRate;
}
