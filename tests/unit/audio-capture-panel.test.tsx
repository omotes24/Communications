import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TranscriptItem } from "@/components/audio/use-realtime-transcription";

/** 文字起こしの代わり。試験から、文字起こしの内容と「声が止んでからの時間」を決める。 */
const transcription = vi.hoisted(() => ({
  items: [] as TranscriptItem[],
  quietMs: null as number | null,
}));

vi.mock("@/components/audio/use-realtime-transcription", () => ({
  useRealtimeTranscription: () => ({
    status: "live",
    error: null,
    items: transcription.items,
    start: vi.fn(),
    stop: vi.fn(),
    setItems: vi.fn(),
    commit: vi.fn(),
    quietMs: () => transcription.quietMs,
  }),
}));

import { AudioCapturePanel } from "@/components/audio/AudioCapturePanel";

const question = "当社を志望した理由を教えていただけますか？";

function item(text: string, final: boolean): TranscriptItem {
  return { id: "item-1", source: "remote", text, final, createdAt: Date.now() };
}

describe("audio capture panel sending detected questions", () => {
  let sent: string[];
  /** 質問と一緒に渡された「質問を含む発話」。渡されなければ undefined。 */
  let heard: Array<string | undefined>;

  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    heard = [];
    transcription.items = [];
    transcription.quietMs = null;
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  /** 録音を始めたあとに、文字起こしが届いたことにする。 */
  function show(items: TranscriptItem[]) {
    const onRemoteTranscript = (text: string, heardContext?: string) => {
      sent.push(text);
      heard.push(heardContext);
    };
    const view = render(
      <AudioCapturePanel
        autoSubmitRemoteFinal
        onRemoteTranscript={onRemoteTranscript}
      />,
    );
    transcription.items = items;
    view.rerender(
      <AudioCapturePanel
        autoSubmitRemoteFinal
        onRemoteTranscript={onRemoteTranscript}
      />,
    );
    return view;
  }

  async function wait(milliseconds: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(milliseconds);
    });
  }

  it("sends a finished question at once", async () => {
    show([item(question, true)]);
    await wait(0);
    expect(sent).toEqual([question]);
  });

  it("sends a question that is still being transcribed once the speaker has paused", async () => {
    // 声が止んで 0.6 秒たっている。
    transcription.quietMs = 600;
    show([item(question, false)]);
    await wait(50);
    expect(sent).toEqual([]);
    await wait(100);
    expect(sent).toEqual([question]);
  });

  it("waits while the speaker is still talking, up to the fixed time", async () => {
    transcription.quietMs = 100;
    show([item(question, false)]);
    await wait(1300);
    expect(sent).toEqual([]);
    await wait(150);
    expect(sent).toEqual([question]);
  });

  it("sends as soon as the speaker pauses during the wait", async () => {
    transcription.quietMs = 100;
    show([item(question, false)]);
    await wait(400);
    expect(sent).toEqual([]);
    transcription.quietMs = 550;
    await wait(120);
    expect(sent).toEqual([question]);
  });

  it("passes the utterance along when the question was cut out of the middle of it", async () => {
    // 句読点の無い文字起こし。質問は「どういうところだと思いますか？」だけが切り出される。
    const utterance =
      "はいありがとうございましたではですね〇〇さんは社会人と学生の違いってどういうところだと思いますか？";
    show([item(utterance, true)]);
    await wait(0);
    expect(sent).toEqual(["どういうところだと思いますか？"]);
    expect(heard).toEqual([utterance]);
  });

  it("passes no utterance when the question is all that was said", async () => {
    show([item(`ありがとうございます。${question}`, true)]);
    await wait(0);
    expect(sent).toEqual([question]);
    expect(heard).toEqual([undefined]);
  });

  it("passes the utterance for a question sent before the transcript is final", async () => {
    const utterance =
      "はいありがとうございましたではですね〇〇さんは社会人と学生の違いってどういうところだと思いますか？";
    transcription.quietMs = 600;
    show([item(utterance, false)]);
    await wait(150);
    expect(sent).toEqual(["どういうところだと思いますか？"]);
    expect(heard).toEqual([utterance]);
  });

  it("waits the fixed time when the voice level is not measured", async () => {
    transcription.quietMs = null;
    show([item(question, false)]);
    await wait(1300);
    expect(sent).toEqual([]);
    await wait(150);
    expect(sent).toEqual([question]);
  });
});
