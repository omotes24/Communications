import { describe, expect, it } from "vitest";

import {
  LinearResampler,
  pcm16BytesToFloat32,
  pcm16DurationSeconds,
  rmsLevel,
} from "@/lib/glasses/pcm";

function toBytes(samples: number[]): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  samples.forEach((sample, index) => view.setInt16(index * 2, sample, true));
  return bytes;
}

describe("glasses pcm", () => {
  it("decodes signed 16-bit little-endian samples", () => {
    const { samples, carry } = pcm16BytesToFloat32(
      toBytes([0, 16384, -16384, 32767, -32768]),
    );
    expect(Array.from(samples)).toEqual([0, 0.5, -0.5, 32767 / 32768, -1]);
    expect(carry).toBeNull();
  });

  it("carries an odd trailing byte into the next frame", () => {
    const bytes = toBytes([1000, -2000, 3000]);
    const first = pcm16BytesToFloat32(bytes.slice(0, 3));
    expect(first.samples).toHaveLength(1);
    expect(first.carry).toBe(bytes[2]);
    const second = pcm16BytesToFloat32(bytes.slice(3), first.carry);
    expect(second.carry).toBeNull();
    expect(Array.from(second.samples)).toEqual([-2000 / 32768, 3000 / 32768]);
  });

  it("resamples 16 kHz audio to the context rate", () => {
    const input = new Float32Array(160).map((_, index) =>
      Math.sin((2 * Math.PI * 440 * index) / 16_000),
    );
    const output = new LinearResampler(16_000, 48_000).process(input);
    // 最初のフレームは先頭のサンプルから始まるので、3 倍より 2 つ少ない。
    expect(output).toHaveLength(478);
    expect(output[0]).toBeCloseTo(input[0], 6);
    expect(output[3]).toBeCloseTo(input[1], 6);
    expect(Math.abs(rmsLevel(output) - rmsLevel(input))).toBeLessThan(0.02);
    expect(new LinearResampler(16_000, 16_000).process(input)).toBe(input);
    expect(
      new LinearResampler(16_000, 48_000).process(new Float32Array(0)),
    ).toHaveLength(0);
  });

  it.each([48_000, 44_100, 24_000])(
    "keeps the waveform continuous across frames at %i Hz",
    (toRate) => {
      const signal = new Float32Array(16_000).map((_, index) =>
        Math.sin((2 * Math.PI * 300 * index) / 16_000),
      );
      const whole = new LinearResampler(16_000, toRate).process(signal);

      // 同じ信号を、大きさのまちまちなフレームに分けて流す。
      const framed = new LinearResampler(16_000, toRate);
      const parts: number[] = [];
      const sizes = [160, 320, 97, 640, 1, 233];
      for (let offset = 0, turn = 0; offset < signal.length; turn += 1) {
        const size = Math.min(
          sizes[turn % sizes.length],
          signal.length - offset,
        );
        parts.push(...framed.process(signal.subarray(offset, offset + size)));
        offset += size;
      }

      // 分けて流しても、まとめて変換したものと同じ波形になる（つなぎ目に段ができない）。
      expect(parts.length).toBe(whole.length);
      let maxDifference = 0;
      for (let index = 0; index < whole.length; index += 1) {
        maxDifference = Math.max(
          maxDifference,
          Math.abs(parts[index] - whole[index]),
        );
      }
      expect(maxDifference).toBeLessThan(1e-4);
      // 長さは、入力の長さにレートの比を掛けたものとほぼ等しい。
      expect(
        Math.abs(whole.length - (signal.length * toRate) / 16_000),
      ).toBeLessThanOrEqual(3);
    },
  );

  it("reports level and duration", () => {
    expect(rmsLevel(new Float32Array(0))).toBe(0);
    expect(rmsLevel(new Float32Array([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5);
    expect(pcm16DurationSeconds(32_000)).toBe(1);
  });
});
