import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { streamMercuryStructured } from "@/lib/ai/mercury";
import { getServerEnv } from "@/lib/openai/env";

const { chatCreate } = vi.hoisted(() => ({ chatCreate: vi.fn() }));

// OpenAI SDK はブラウザに似た環境（jsdom）では生成を拒むので、通信部分だけ差し替える。
vi.mock("openai", () => ({
  default: class {
    chat = { completions: { create: chatCreate } };
  },
}));

type Step = { afterMs: number; content?: string; error?: Error };
type Call = { stream: boolean; signal?: AbortSignal; startedAtMs: number };

const schema = z.object({ answer: z.string(), points: z.array(z.string()) });
const originalEnv = process.env;

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/** SDK のストリームと同じく、中断されたら黙って終わる。 */
function fakeStream(steps: Step[], signal: AbortSignal) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const step of steps) {
        await wait(step.afterMs, signal);
        if (signal.aborted) {
          return;
        }
        if (step.error) {
          throw step.error;
        }
        yield {
          choices: [{ delta: { content: step.content }, finish_reason: null }],
        };
      }
      yield {
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 20 },
      };
    },
  };
}

function split(text: string, afterMs: number, firstAfterMs: number): Step[] {
  const middle = Math.ceil(text.length / 2);
  return [
    { afterMs: firstAfterMs, content: text.slice(0, middle) },
    { afterMs, content: text.slice(middle) },
  ];
}

describe("Mercury streaming", () => {
  let calls: Call[];
  let scripts: Step[][];
  let startedAtMs: number;

  beforeEach(() => {
    vi.useFakeTimers();
    process.env = {
      ...originalEnv,
      AI_MOCK_MODE: "false",
      AI_PROVIDER: "openai",
      OPENAI_API_KEY: "test-openai-key",
      MERCURY_API_KEY: "test-mercury-key",
    };
    calls = [];
    scripts = [];
    startedAtMs = Date.now();
    chatCreate.mockReset();
    chatCreate.mockImplementation(
      async (
        body: { stream?: boolean },
        options: { signal?: AbortSignal },
      ): Promise<unknown> => {
        const index = calls.length;
        calls.push({
          stream: body.stream === true,
          signal: options.signal,
          startedAtMs: Date.now() - startedAtMs,
        });
        if (options.signal?.aborted) {
          throw new Error("Request was aborted.");
        }
        if (body.stream !== true) {
          return {
            choices: [
              {
                message: { content: '{"answer":"出し直し","points":[]}' },
                finish_reason: "stop",
              },
            ],
            usage: {},
          };
        }
        return fakeStream(
          scripts[index] ?? [],
          options.signal ?? new AbortController().signal,
        );
      },
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    process.env = originalEnv;
  });

  function start(
    hedgeAfterMs?: number,
    signal?: AbortSignal,
    salvage?: (partial: unknown) => z.infer<typeof schema> | null,
  ) {
    const deltas: string[] = [];
    const settled = { done: false, atMs: 0 };
    const promise = streamMercuryStructured(
      {
        env: getServerEnv(),
        model: "inception/mercury-3",
        input: "質問",
        schema,
        name: "draft",
        hedgeAfterMs,
        signal,
        salvage,
      },
      (buffer) => deltas.push(buffer),
    ).finally(() => {
      settled.done = true;
      settled.atMs = Date.now() - startedAtMs;
    });
    // 失敗する試験で、待つ前に未処理の拒否にならないようにする。
    promise.catch(() => undefined);
    return { promise, deltas, settled };
  }

  it("reads a reply with a missing comma without asking again", async () => {
    scripts[0] = split('{"answer":"はい。","points":["a"]"extra":1}', 50, 100);
    const { promise } = start();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(promise).resolves.toMatchObject({
      output_parsed: { answer: "はい。", points: ["a"] },
    });
    expect(calls).toHaveLength(1);
  });

  it("completes a reply that ends halfway instead of asking again", async () => {
    const salvage = (partial: unknown) => {
      const value = partial as { answer?: unknown; points?: unknown };
      return typeof value.answer === "string"
        ? { answer: value.answer, points: [] }
        : null;
    };
    // 本文のあとの項目の途中で終わった出力は、本文をそのまま使う。
    scripts[0] = split(
      '{"answer":"本文は揃っている。","points":["a","',
      50,
      100,
    );
    const completed = start(undefined, undefined, salvage);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(completed.promise).resolves.toMatchObject({
      output_parsed: { answer: "本文は揃っている。", points: [] },
    });
    expect(calls).toHaveLength(1);

    // 本文の途中で終わった出力は補えないので、従来どおり出し直す。
    scripts[1] = split('{"answer":"本文の途中で終わ', 50, 100);
    const retried = start(undefined, undefined, salvage);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(retried.promise).resolves.toMatchObject({
      output_parsed: { answer: "出し直し" },
    });
    expect(calls.map((call) => call.stream)).toEqual([true, true, false]);
  });

  it("uses one request when the text starts in time", async () => {
    // 本文は 1.3 秒で出始め、2 本目を出す時刻（2.0 秒）にはまだ続きを受信している。
    scripts[0] = split('{"answer":"一本目","points":[]}', 1_500, 1_300);
    const { promise, deltas } = start(2_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(promise).resolves.toMatchObject({
      output_parsed: { answer: "一本目" },
    });
    expect(calls).toHaveLength(1);
    expect(deltas.at(-1)).toBe('{"answer":"一本目","points":[]}');
  });

  it("starts a second request when no text has arrived and uses it", async () => {
    scripts[0] = split('{"answer":"一本目","points":[]}', 500, 7_000);
    scripts[1] = split('{"answer":"二本目","points":[]}', 500, 1_200);
    const { promise, deltas, settled } = start(2_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(promise).resolves.toMatchObject({
      output_parsed: { answer: "二本目" },
      usage: { completion_tokens: 20 },
    });
    expect(calls.map((call) => call.startedAtMs)).toEqual([0, 2_000]);
    // 2.0 + 1.2 + 0.5 秒で終わる。止まった 1 本目（7 秒）は待たない。
    expect(settled.atMs).toBe(3_700);
    expect(calls[0].signal?.aborted).toBe(true);
    // 途中経過は 2 本目だけ。
    expect(deltas.every((buffer) => !buffer.includes("一本目"))).toBe(true);
  });

  it("keeps the first request when it answers before the second", async () => {
    scripts[0] = split('{"answer":"一本目","points":[]}', 500, 2_500);
    scripts[1] = split('{"answer":"二本目","points":[]}', 500, 1_500);
    const { promise, deltas } = start(2_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(promise).resolves.toMatchObject({
      output_parsed: { answer: "一本目" },
    });
    expect(calls).toHaveLength(2);
    expect(calls[1].signal?.aborted).toBe(true);
    expect(deltas.every((buffer) => !buffer.includes("二本目"))).toBe(true);
  });

  it("uses the second request when the first one fails", async () => {
    scripts[0] = [{ afterMs: 2_500, error: new Error("接続が切れました") }];
    scripts[1] = split('{"answer":"二本目","points":[]}', 500, 1_200);
    const { promise } = start(2_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(promise).resolves.toMatchObject({
      output_parsed: { answer: "二本目" },
    });
  });

  it("reports the failure when both requests fail", async () => {
    scripts[0] = [{ afterMs: 2_500, error: new Error("一本目の失敗") }];
    scripts[1] = [{ afterMs: 1_000, error: new Error("二本目の失敗") }];
    const { promise } = start(2_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(promise).rejects.toThrow("一本目の失敗");
    expect(calls).toHaveLength(2);
  });

  it("waits for a slow reply when no second request is allowed", async () => {
    scripts[0] = split('{"answer":"一本目","points":[]}', 500, 7_000);
    const { promise, settled } = start();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(promise).resolves.toMatchObject({
      output_parsed: { answer: "一本目" },
    });
    expect(calls).toHaveLength(1);
    expect(settled.atMs).toBe(7_500);
  });

  it("does not start a second request after the first has ended", async () => {
    // 本文なしで終わった 1 本目は、従来どおりストリームなしの出し直しに進む。
    scripts[0] = [];
    const { promise } = start(2_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(promise).resolves.toMatchObject({
      output_parsed: { answer: "出し直し" },
    });
    expect(calls.map((call) => call.stream)).toEqual([true, false]);
  });

  it("stops both requests when the caller cancels", async () => {
    scripts[0] = split('{"answer":"一本目","points":[]}', 500, 7_000);
    scripts[1] = split('{"answer":"二本目","points":[]}', 500, 7_000);
    const controller = new AbortController();
    const { promise, deltas, settled } = start(2_000, controller.signal);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(calls).toHaveLength(2);
    controller.abort();
    await vi.advanceTimersByTimeAsync(100);
    await expect(promise).rejects.toThrow();
    expect(settled.atMs).toBeLessThan(3_200);
    expect(calls[0].signal?.aborted).toBe(true);
    expect(calls[1].signal?.aborted).toBe(true);
    expect(deltas).toHaveLength(0);
  });

  it("does not start a second request after the caller has cancelled", async () => {
    scripts[0] = split('{"answer":"一本目","points":[]}', 500, 7_000);
    const controller = new AbortController();
    const { promise } = start(2_000, controller.signal);
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(promise).rejects.toThrow();
    expect(calls.filter((call) => call.stream)).toHaveLength(1);
  });
});
