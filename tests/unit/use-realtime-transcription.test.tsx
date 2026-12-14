import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useRealtimeTranscription } from "@/components/audio/use-realtime-transcription";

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
