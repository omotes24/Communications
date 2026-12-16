import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useRealtimeTranscription } from "@/components/audio/use-realtime-transcription";

/** 音量の計測の代わり。試験から音量を流し込む。 */
const meter = vi.hoisted(() => ({
  available: true,
  onLevel: null as ((rms: number, seconds: number) => void) | null,
  stopped: 0,
}));

vi.mock("@/lib/audio/level-meter", () => ({
  levelFrameSeconds: 0.05,
  startLevelMeter: vi.fn(
    async (
      _stream: MediaStream,
      onLevel: (rms: number, seconds: number) => void,
    ) => {
      if (!meter.available) {
        return null;
      }
      meter.onLevel = onLevel;
      return {
        stop: () => {
          meter.stopped += 1;
          meter.onLevel = null;
        },
      };
    },
  ),
}));

function jsonResponse(body: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers: { "Content-Type": "application/json" },
  });
}

function createLiveStream(): MediaStream {
  const track = {
    readyState: "live",
    stop: vi.fn(),
  } as unknown as MediaStreamTrack;
  return {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream;
}

type Listener = (event?: unknown) => void;

class FakeDataChannel {
  readyState = "connecting";
  sent: string[] = [];
  private listeners = new Map<string, Listener[]>();

  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(data: string) {
    this.sent.push(data);
  }

  open() {
    this.readyState = "open";
    this.listeners.get("open")?.forEach((listener) => listener());
  }

  close() {
    this.readyState = "closed";
    this.listeners.get("close")?.forEach((listener) => listener());
  }

  /** サーバーからのイベントが届いたことにする。 */
  receive(event: Record<string, unknown>) {
    this.listeners
      .get("message")
      ?.forEach((listener) => listener({ data: JSON.stringify(event) }));
  }
}

class FakePeerConnection {
  static channel: FakeDataChannel | null = null;

  addTrack() {}

  createDataChannel() {
    FakePeerConnection.channel = new FakeDataChannel();
    return FakePeerConnection.channel;
  }

  async createOffer() {
    return { type: "offer", sdp: "offer-sdp" };
  }

  async setLocalDescription() {}

  async setRemoteDescription() {}

  getSenders() {
    return [];
  }

  close() {}
}

function mockRealtimeFetch() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
    String(input).includes("/api/realtime-session")
      ? jsonResponse({
          value: "ek_test",
          provider: "openai",
          reservationSeconds: 180,
        })
      : new Response("answer-sdp", { status: 200 }),
  );
}

function sentCommits(): number {
  return (FakePeerConnection.channel?.sent ?? []).filter(
    (message) => JSON.parse(message).type === "input_audio_buffer.commit",
  ).length;
}

describe("useRealtimeTranscription", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("renews token reservations without ending an active transcription", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () =>
        jsonResponse({
          value: "mock-ephemeral-token",
          model: "mock",
          provider: "openai",
          reservationSeconds: 2,
        }),
      );
    const stream = createLiveStream();
    const { result, unmount } = renderHook(() => useRealtimeTranscription());

    await act(async () => {
      await result.current.start(stream, "remote", {
        transcriptionDelay: "xhigh",
      });
    });

    expect(result.current.status).toBe("live");
    expect(result.current.error).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      transcriptionDelay: "xhigh",
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });

    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      transcriptionDelay: "xhigh",
    });
    expect(result.current.status).toBe("live");
    expect(result.current.error).toBeNull();

    act(() => {
      result.current.stop({ stopTracks: false });
    });
    unmount();
  });

  it("commits the audio buffer at a fixed interval by default", async () => {
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection);
    mockRealtimeFetch();
    const { result, unmount } = renderHook(() => useRealtimeTranscription());

    await act(async () => {
      await result.current.start(createLiveStream(), "remote");
    });
    expect(result.current.status).toBe("live");
    act(() => FakePeerConnection.channel?.open());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3700);
    });
    expect(sentCommits()).toBe(2);

    act(() => result.current.stop({ stopTracks: false }));
    unmount();
    vi.unstubAllGlobals();
  });

  it("leaves commits to the caller in manual mode", async () => {
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection);
    const fetchMock = mockRealtimeFetch();
    const { result, unmount } = renderHook(() => useRealtimeTranscription());

    // つながる前は確定を送れない。
    expect(result.current.commit()).toBe(false);
    await act(async () => {
      await result.current.start(createLiveStream(), "remote", {
        transcriptionDelay: "high",
        commitMode: "manual",
      });
    });
    // 確定の出し方は端末側だけの設定で、サーバーへは送らない。
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      transcriptionDelay: "high",
    });
    act(() => FakePeerConnection.channel?.open());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(sentCommits()).toBe(0);

    expect(result.current.commit()).toBe(true);
    expect(sentCommits()).toBe(1);

    act(() => result.current.stop({ stopTracks: false }));
    expect(result.current.commit()).toBe(false);
    unmount();
    vi.unstubAllGlobals();
  });
});

describe("useRealtimeTranscription committing at the end of an utterance", () => {
  const quiet = 0.0005;
  const voice = 0.08;

  beforeEach(() => {
    // 区切りのタイミングは performance.now() で測っているので、それも試験の時計に合わせる。
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
        "performance",
      ],
    });
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection);
    meter.available = true;
    meter.onLevel = null;
    meter.stopped = 0;
    mockRealtimeFetch();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function startLive() {
    const view = renderHook(() => useRealtimeTranscription());
    await act(async () => {
      await view.result.current.start(createLiveStream(), "remote", {
        commitMode: "utterance",
      });
    });
    await act(async () => {
      FakePeerConnection.channel?.open();
      await vi.advanceTimersByTimeAsync(0);
    });
    return view;
  }

  /** 50 ミリ秒ごとの音量を、指定した長さだけ流す。 */
  async function feed(rms: number, milliseconds: number) {
    for (let elapsed = 0; elapsed < milliseconds; elapsed += 50) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
        meter.onLevel?.(rms, 0.05);
      });
    }
  }

  function partial(itemId: string, delta: string) {
    act(() =>
      FakePeerConnection.channel?.receive({
        type: "conversation.item.input_audio_transcription.delta",
        item_id: itemId,
        delta,
      }),
    );
  }

  it("commits when the speaker stops, not in the middle of the speech", async () => {
    const view = await startLive();

    await feed(quiet, 500);
    // 4 秒続けて話している間は、区切らない（一定間隔なら 2 回区切っている）。
    await feed(voice, 4000);
    expect(sentCommits()).toBe(0);
    // 声が止んで 1 秒たったら、発話を 1 つの区切りとして確定する（音量をならして
    // いるぶん、声が止んだと分かるまでに 0.3 秒ほどかかる）。
    await feed(quiet, 1000);
    expect(sentCommits()).toBe(0);
    await feed(quiet, 500);
    expect(sentCommits()).toBe(1);

    act(() => view.result.current.stop({ stopTracks: false }));
    expect(meter.stopped).toBe(1);
    view.unmount();
  });

  it("waits a little longer while the words so far end mid-sentence", async () => {
    const view = await startLive();

    await feed(quiet, 500);
    await feed(voice, 2000);
    partial("item-1", "周りからはどういう人だと言われ");
    // 言いかけなので、1 秒では区切らず、2 秒まで待つ。
    await feed(quiet, 1800);
    expect(sentCommits()).toBe(0);
    await feed(quiet, 700);
    expect(sentCommits()).toBe(1);
    view.unmount();
  });

  it("commits sooner when the words so far end a sentence", async () => {
    const view = await startLive();

    await feed(quiet, 500);
    await feed(voice, 2000);
    partial("item-1", "志望理由を教えていただけますか？");
    // 言い終わっているので、0.6 秒で区切る。
    await feed(quiet, 500);
    expect(sentCommits()).toBe(0);
    await feed(quiet, 500);
    expect(sentCommits()).toBe(1);

    // 確定した区切りの文字が遅れて届いても、次の発話の途中経過としては扱わない
    // （言いかけの文字として扱うと、次の発話の区切りを 2 秒まで待ってしまう）。
    partial("item-1", "よろしく");
    await feed(voice, 2000);
    await feed(quiet, 1500);
    expect(sentCommits()).toBe(2);
    view.unmount();
  });

  it("falls back to the fixed interval when the level cannot be measured", async () => {
    meter.available = false;
    const view = await startLive();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3700);
    });
    expect(sentCommits()).toBe(2);
    view.unmount();
  });

  it("covers with the fixed interval while the level stops arriving", async () => {
    const view = await startLive();

    await feed(quiet, 500);
    // 音量が届かなくなった（音声の処理が止められた）。3 秒を過ぎたら、一定間隔で確定する。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(sentCommits()).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(sentCommits()).toBe(2);

    // また届くようになったら、話の切れ目での確定に戻る。
    const before = sentCommits();
    await feed(voice, 4000);
    expect(sentCommits()).toBe(before);
    view.unmount();
  });

  it("does not list the silent stretches", async () => {
    const view = await startLive();

    act(() =>
      FakePeerConnection.channel?.receive({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "silent-1",
        transcript: "",
      }),
    );
    expect(view.result.current.items).toEqual([]);

    partial("item-1", "志望理由を");
    act(() =>
      FakePeerConnection.channel?.receive({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item-1",
        transcript: "志望理由を教えてください。",
      }),
    );
    expect(view.result.current.items).toMatchObject([
      { id: "item-1", text: "志望理由を教えてください。", final: true },
    ]);
    view.unmount();
  });
});
