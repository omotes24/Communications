import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  encodePcm16Base64,
  REALTIME_SOCKET_URL,
  RealtimeTranscriptionSocket,
  realtimeSocketTuning,
  type RealtimeSocketLike,
  type RealtimeSocketStatus,
} from "@/lib/glasses/realtime-socket";

type Meta = { label: string };

class FakeSocket implements RealtimeSocketLike {
  readyState = 0;
  bufferedAmount = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;

  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  /** サーバーが接続を受け入れ、セッションの開始を知らせる。 */
  accept(): void {
    this.readyState = 1;
    this.onopen?.({});
    this.emit({ type: "session.created" });
  }

  emit(event: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(event) });
  }

  /** サーバー側から切れる。 */
  drop(): void {
    this.readyState = 3;
    this.onclose?.({});
  }

  types(): string[] {
    return this.sent.map((event) => String(event.type));
  }
}

/** 16kHz・50ms の PCM16 フレーム（800 サンプル）。 */
function frame(amplitude = 1000): Uint8Array {
  const bytes = new Uint8Array(1600);
  for (let index = 0; index < 800; index += 1) {
    const value = Math.round(Math.sin(index / 5) * amplitude) & 0xffff;
    bytes[index * 2] = value & 0xff;
    bytes[index * 2 + 1] = value >> 8;
  }
  return bytes;
}

describe("realtime transcription socket", () => {
  let sockets: FakeSocket[];
  let statuses: Array<[RealtimeSocketStatus, string | null]>;
  let partials: Array<[string, string]>;
  let finals: Array<[string, string, Meta | null]>;
  let requestSession: ReturnType<typeof vi.fn>;

  function create(): RealtimeTranscriptionSocket<Meta> {
    return new RealtimeTranscriptionSocket<Meta>({
      requestSession: requestSession as unknown as () => Promise<{
        value?: string;
        reservationSeconds?: number;
      }>,
      onStatus: (status, error) => statuses.push([status, error]),
      onPartial: (itemId, text) => partials.push([itemId, text]),
      onFinal: (itemId, text, meta) => finals.push([itemId, text, meta]),
      createSocket: (url, protocols) => {
        const socket = new FakeSocket(url, protocols);
        sockets.push(socket);
        return socket;
      },
    });
  }

  async function startLive(): Promise<RealtimeTranscriptionSocket<Meta>> {
    const transcriber = create();
    const started = transcriber.start();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].accept();
    await started;
    return transcriber;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    sockets = [];
    statuses = [];
    partials = [];
    finals = [];
    requestSession = vi.fn(async () => ({
      value: "ek_test",
      reservationSeconds: 180,
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("connects with the short-lived key as a subprotocol and waits for the session", async () => {
    const transcriber = create();
    const started = transcriber.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets[0].url).toBe(REALTIME_SOCKET_URL);
    expect(sockets[0].protocols).toEqual([
      "realtime",
      "openai-insecure-api-key.ek_test",
    ]);
    expect(statuses.at(-1)).toEqual(["connecting", null]);
    sockets[0].accept();
    await started;
    expect(statuses.at(-1)).toEqual(["live", null]);
    transcriber.stop();
    expect(sockets[0].closed).toBe(true);
    expect(statuses.at(-1)).toEqual(["idle", null]);
  });

  it("fails the first connection so that the caller can fall back", async () => {
    // セッションが始まる前に切れた。
    const closedEarly = create();
    const first = closedEarly.start();
    first.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].drop();
    await expect(first).rejects.toThrow("接続できません");

    // 応答がないまま時間切れ。
    const silent = create();
    const second = silent.start();
    second.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(realtimeSocketTuning.connectTimeoutMs);
    await expect(second).rejects.toThrow("時間切れ");
    expect(sockets[1].closed).toBe(true);

    // 鍵が受け付けられなかった。
    const rejected = create();
    const third = rejected.start();
    third.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    sockets[2].readyState = 1;
    sockets[2].emit({ type: "error", error: { code: "invalid_api_key" } });
    await expect(third).rejects.toThrow("開始できません");

    // 直接つなげない設定（モック、別の事業者）。
    requestSession.mockResolvedValueOnce({ value: "mock-ephemeral-token" });
    await expect(create().start()).rejects.toThrow("直接接続できません");
    requestSession.mockRejectedValueOnce(
      new Error("セッションを作成できません"),
    );
    await expect(create().start()).rejects.toThrow("作成できません");
    expect(statuses.at(-1)).toEqual(["idle", null]);
  });

  it("sends the audio as 24 kHz PCM and commits with what it was told", async () => {
    const transcriber = await startLive();
    transcriber.append(frame());
    const appended = sockets[0].sent[0];
    expect(appended.type).toBe("input_audio_buffer.append");
    // 16kHz の 800 サンプルが、24kHz の約 1200 サンプル（2400 バイト）になる。
    // つなぎ目をまたいで補間するので、最初のフレームだけ 1 サンプル少ない。
    expect(atob(String(appended.audio)).length).toBe(2398);

    // 0.1 秒に満たない音声では確定しない。
    expect(transcriber.commit({ label: "short" })).toBe(false);
    transcriber.append(frame());
    transcriber.append(frame());
    // 2 つ目からは、1 フレームがちょうど 1200 サンプルになる。
    expect(atob(String(sockets[0].sent[2].audio)).length).toBe(2400);
    expect(transcriber.commit({ label: "first" })).toBe(true);
    // 送る音声が無いので、続けては確定しない。
    expect(transcriber.commit({ label: "nothing" })).toBe(false);
    const commit = sockets[0].sent.at(-1);
    expect(commit?.type).toBe("input_audio_buffer.commit");

    sockets[0].emit({
      type: "conversation.item.input_audio_transcription.delta",
      item_id: "item_1",
      delta: "志望理由は",
    });
    sockets[0].emit({
      type: "conversation.item.input_audio_transcription.delta",
      item_id: "item_1",
      delta: "何でしょうか",
    });
    expect(partials).toEqual([
      ["item_1", "志望理由は"],
      ["item_1", "志望理由は何でしょうか"],
    ]);
    sockets[0].emit({
      type: "input_audio_buffer.committed",
      item_id: "item_1",
    });
    sockets[0].emit({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item_1",
      transcript: "志望理由は何でしょうか。",
    });
    expect(finals).toEqual([
      ["item_1", "志望理由は何でしょうか。", { label: "first" }],
    ]);
  });

  it("keeps each commit paired with its transcript when one is rejected as too short", async () => {
    const transcriber = await startLive();
    const commitIds: string[] = [];
    for (const label of ["a", "b", "c"]) {
      transcriber.append(frame());
      transcriber.append(frame());
      transcriber.append(frame());
      transcriber.commit({ label });
      commitIds.push(String(sockets[0].sent.at(-1)?.event_id));
    }
    expect(new Set(commitIds).size).toBe(3);
    sockets[0].emit({
      type: "input_audio_buffer.committed",
      item_id: "item_a",
    });
    // 2 つ目は短すぎて確定されなかった。
    sockets[0].emit({
      type: "error",
      error: {
        code: "input_audio_buffer_commit_empty",
        event_id: commitIds[1],
      },
    });
    sockets[0].emit({
      type: "input_audio_buffer.committed",
      item_id: "item_c",
    });
    for (const item of ["item_c", "item_a"]) {
      sockets[0].emit({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: item,
        transcript: item,
      });
    }
    expect(finals).toEqual([
      ["item_c", "item_c", { label: "c" }],
      ["item_a", "item_a", { label: "a" }],
    ]);
  });

  it("reconnects by itself and sends what was heard in the meantime", async () => {
    const transcriber = await startLive();
    transcriber.append(frame());
    sockets[0].emit({
      type: "conversation.item.input_audio_transcription.delta",
      item_id: "item_cut",
      delta: "学生時代に",
    });
    sockets[0].drop();
    expect(statuses.at(-1)?.[0]).toBe("reconnecting");
    // 確定を待っていた区切りは、届いていた途中経過のまま確定扱いにする。
    expect(finals).toEqual([["item_cut", "学生時代に", null]]);

    // つなぎ直すまでのあいだに届いた音声と確定は、順番どおりにためておく。
    for (let index = 0; index < 4; index += 1) {
      transcriber.append(frame());
    }
    expect(transcriber.commit({ label: "queued" })).toBe(true);
    transcriber.append(frame());
    expect(transcriber.stats().queuedSeconds).toBeCloseTo(0.25, 2);

    await vi.advanceTimersByTimeAsync(
      realtimeSocketTuning.reconnectDelaysMs[0],
    );
    expect(requestSession).toHaveBeenCalledTimes(2);
    sockets[1].accept();
    expect(statuses.at(-1)).toEqual(["live", null]);
    expect(sockets[1].types()).toEqual([
      "input_audio_buffer.append",
      "input_audio_buffer.append",
      "input_audio_buffer.append",
      "input_audio_buffer.append",
      "input_audio_buffer.commit",
      "input_audio_buffer.append",
    ]);
    expect(transcriber.stats().queuedSeconds).toBe(0);
    sockets[1].emit({
      type: "input_audio_buffer.committed",
      item_id: "item_2",
    });
    sockets[1].emit({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item_2",
      transcript: "力を入れたことは何ですか。",
    });
    expect(finals.at(-1)).toEqual([
      "item_2",
      "力を入れたことは何ですか。",
      { label: "queued" },
    ]);
    // 切れた接続からあとで届いたものは使わない。
    sockets[0].emit({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item_old",
      transcript: "古い接続",
    });
    expect(finals).toHaveLength(2);
  });

  it("keeps trying while the network is down, then recovers", async () => {
    const transcriber = await startLive();
    requestSession.mockRejectedValue(new Error("オフライン"));
    sockets[0].drop();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(requestSession.mock.calls.length).toBeGreaterThanOrEqual(5);
    expect(statuses.at(-1)?.[0]).toBe("reconnecting");
    expect(sockets).toHaveLength(1);

    requestSession.mockResolvedValue({ value: "ek_next" });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(sockets).toHaveLength(2);
    sockets[1].accept();
    expect(statuses.at(-1)).toEqual(["live", null]);
    transcriber.stop();
  });

  it("drops the oldest audio when it has been offline for too long", async () => {
    const transcriber = await startLive();
    requestSession.mockRejectedValue(new Error("オフライン"));
    sockets[0].drop();
    // 30 秒ぶんの音声。2 秒ごとに確定の合図をはさむ。
    for (let index = 0; index < 600; index += 1) {
      transcriber.append(frame());
      if (index % 40 === 39) {
        transcriber.commit({ label: `c${index}` });
      }
    }
    expect(transcriber.stats().queuedSeconds).toBeLessThanOrEqual(
      realtimeSocketTuning.maxQueuedSeconds,
    );
    expect(transcriber.stats().queuedSeconds).toBeGreaterThan(
      realtimeSocketTuning.maxQueuedSeconds - 1,
    );
    transcriber.stop();
  });

  it("replaces a connection that stopped answering", async () => {
    const transcriber = await startLive();
    for (let index = 0; index < 3; index += 1) {
      transcriber.append(frame());
    }
    transcriber.commit({ label: "unanswered" });
    // 音声は 50ms ごとに届き続けるが、確定への応答が返らない。
    for (let index = 0; index < 170; index += 1) {
      await vi.advanceTimersByTimeAsync(50);
      transcriber.append(frame());
    }
    expect(statuses.at(-1)?.[0]).toBe("reconnecting");
    expect(sockets[0].closed).toBe(true);
    transcriber.stop();
  });

  it("does not mistake a suspended page for a dead connection", async () => {
    const transcriber = await startLive();
    for (let index = 0; index < 3; index += 1) {
      transcriber.append(frame());
    }
    transcriber.commit({ label: "before-sleep" });
    // 端末がページを 50 秒止めた。再開の直後は、まだ応答を読めていない。
    await vi.advanceTimersByTimeAsync(50_000);
    transcriber.append(frame());
    expect(statuses.at(-1)).toEqual(["live", null]);
    sockets[0].emit({
      type: "input_audio_buffer.committed",
      item_id: "item_1",
    });
    sockets[0].emit({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item_1",
      transcript: "止まる前の発話",
    });
    expect(finals).toEqual([
      ["item_1", "止まる前の発話", { label: "before-sleep" }],
    ]);
    transcriber.stop();
  });

  it("renews the usage reservation without reconnecting", async () => {
    const transcriber = await startLive();
    expect(requestSession).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(165_000);
    expect(requestSession).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(1);
    transcriber.stop();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(requestSession).toHaveBeenCalledTimes(2);
  });

  it("ignores everything after stop", async () => {
    const transcriber = await startLive();
    transcriber.stop();
    transcriber.append(frame());
    expect(transcriber.commit({ label: "late" })).toBe(false);
    expect(sockets[0].sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
  });

  it("encodes samples as little-endian PCM16", () => {
    const bytes = atob(encodePcm16Base64(new Float32Array([0, 1, -1, 0.5, 2])));
    const values = [];
    for (let index = 0; index < bytes.length; index += 2) {
      const value =
        bytes.charCodeAt(index) | (bytes.charCodeAt(index + 1) << 8);
      values.push(value >= 0x8000 ? value - 0x10000 : value);
    }
    expect(values).toEqual([0, 32767, -32767, 16384, 32767]);
  });
});
