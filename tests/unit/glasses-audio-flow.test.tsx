import {
  act,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GlassesInterviewScreen } from "@/components/glasses/GlassesInterviewScreen";
import { defaultStorage } from "@/lib/storage/browser-store";

type Role = "self" | "other" | "unknown";
type AudioListener = (frame: { pcm: Uint8Array; speakerRole: Role }) => void;

// 実時間のタイマーで動かす試験。CI の遅い実行環境でも待ち切れるよう、waitFor の上限を
// 既定の 1 秒から延ばす（条件が揃えばすぐ返るので、通るときにかかる時間は変わらない）。
configure({ asyncUtilTimeout: 5000 });

const hud = vi.hoisted(() => ({
  audioListeners: [] as AudioListener[],
  micCalls: [] as Array<[boolean, string | undefined]>,
}));

// グラスの代わり。音声のフレームを試験から流し込めるようにする。
vi.mock("@/lib/glasses/even-hud", () => ({
  EvenHud: {
    connect: async () => ({
      onGesture: () => () => undefined,
      onLifecycle: () => () => undefined,
      onAudio: (listener: AudioListener) => {
        hud.audioListeners.push(listener);
        return () => undefined;
      },
      mount: async () => undefined,
      render: () => undefined,
      setMicrophone: async (open: boolean, source?: string) => {
        hud.micCalls.push([open, source]);
        return true;
      },
      requestExit: async () => undefined,
      dispose: async () => undefined,
    }),
  },
}));

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  bufferedAmount = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: Array<Record<string, unknown>> = [];

  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.readyState = 3;
  }

  accept(): void {
    this.readyState = 1;
    this.onopen?.({});
    this.emit({ type: "session.created" });
  }

  emit(event: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(event) });
  }

  drop(): void {
    this.readyState = 3;
    this.onclose?.({});
  }

  count(type: string): number {
    return this.sent.filter((event) => event.type === type).length;
  }

  private answered = 0;

  /**
   * まだ応えていない確定のすべてに、文字起こしを返す。最後の確定（いま言い終えた発話）に
   * transcript を返し、それより前の確定（話し手が替わる前の無音など）には空を返す。
   */
  transcribe(transcript: string): void {
    const pending = this.count("input_audio_buffer.commit") - this.answered;
    for (let index = 0; index < pending; index += 1) {
      this.answered += 1;
      const itemId = `item_${this.answered}`;
      this.emit({ type: "input_audio_buffer.committed", item_id: itemId });
      this.emit({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: itemId,
        transcript: index === pending - 1 ? transcript : "",
      });
    }
  }
}

const draft = {
  question: "学生時代に力を入れたことを教えてください。",
  talkingPoints: ["結論", "経緯", "入社後"],
  answer: "私が学生時代に最も力を入れたのは、検知システムの社会実装です。",
  evidenceUsed: [],
  missingInformation: [],
  caution: null,
};

const longAnswer =
  "私が学生時代に最も力を入れたのは、野生動物の出没を検知するシステムの社会実装です。山形県鶴岡市の自治体所有地で、現地の方へのヒアリングから始め、設置の許可調整、端末内で完結する推論の実装、画像の整理と運用の改善までを一貫して担当しました。特に意識したのは、精度の高い仕組みを作って終わりにせず、現場の方が判断に使える状態まで持っていくことです。この経験で培った、課題を聞き取り形にする力を、御社でも活かしたいと考えています。";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** 16kHz・50ms の PCM16 フレーム。 */
function frame(amplitude: number): Uint8Array {
  const bytes = new Uint8Array(1600);
  for (let index = 0; index < 800; index += 1) {
    const value = Math.round(Math.sin(index / 5) * amplitude) & 0xffff;
    bytes[index * 2] = value & 0xff;
    bytes[index * 2 + 1] = value >> 8;
  }
  return bytes;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 待たずにまとめて流す。話した時間はフレームの長さで数えるので、長い発話を一気に進められる。 */
function pour(count: number, amplitude: number, roles: Role[]) {
  act(() => {
    for (let index = 0; index < count; index += 1) {
      for (const listener of hud.audioListeners) {
        listener({
          pcm: frame(amplitude),
          speakerRole: roles[index % roles.length],
        });
      }
    }
  });
}

/** 実時間で 50ms ごとにフレームを流す。role は 1 フレームごとに順に使う。 */
async function feed(count: number, amplitude: number, roles: Role[]) {
  for (let index = 0; index < count; index += 1) {
    act(() => {
      for (const listener of hud.audioListeners) {
        listener({
          pcm: frame(amplitude),
          speakerRole: roles[index % roles.length],
        });
      }
    });
    await sleep(50);
  }
}

/** 相手の声の大きさ（スピーカーや向かいの席。0.015 ほど）と、本人の声の大きさ（0.1 ほど）。 */
const otherVoice = 700;
const ownVoice = 4500;

/**
 * 少し黙ってから話し、言い終えて黙る。音声は 0.4 秒遅らせて送る（話し始めを本人の発話に
 * 入れるため）ので、言い終わりの確定（間 1.0 秒 + 余裕 0.25 秒）はその分あとになる。
 */
async function speak(roles: Role[], amplitude = otherVoice) {
  await feed(6, 30, ["other"]);
  await feed(24, amplitude, roles);
  await feed(36, 30, ["other"]);
}

/** 遅らせて送る音声のフレーム数（0.4 秒 / 50ms）。 */
const lookbackFrames = 8;

function hudText(key: "status" | "body" | "footer"): string {
  const index = { status: 0, body: 1, footer: 2 }[key];
  const preview = screen.getByLabelText("グラスの表示");
  return preview.querySelectorAll("pre")[index]?.textContent ?? "";
}

// 音声のフレームを実時間（50ms ごと）で流すので、実行環境が一時的に止まると発話の区切りが
// ずれる。たまたまの失敗で CI を落とさないよう、失敗した試験は 2 回までやり直す。
describe("glasses audio flow", { retry: 2 }, () => {
  let calls: string[];
  let answerQuestions: string[];
  let retryText: string | null;
  let answerDraft: typeof draft;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    hud.audioListeners.length = 0;
    hud.micCalls.length = 0;
    FakeWebSocket.instances = [];
    calls = [];
    answerQuestions = [];
    retryText = null;
    answerDraft = draft;
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/storage") {
        return jsonResponse({ storage: defaultStorage });
      }
      calls.push(url);
      if (url === "/api/realtime-session") {
        return jsonResponse({ value: "ek_test", reservationSeconds: 180 });
      }
      if (url === "/api/classify-question") {
        return jsonResponse({
          isQuestion: true,
          confidence: 0.9,
          question: draft.question,
          category: "experience",
          requiresPersonalExample: true,
          reason: "",
        });
      }
      if (url === "/api/transcribe-audio") {
        const form = init?.body as FormData;
        return retryText !== null && form.get("purpose") === "retry"
          ? jsonResponse({ text: retryText })
          : jsonResponse({ text: "" });
      }
      if (url === "/api/generate-answer") {
        answerQuestions.push(
          (JSON.parse(String(init?.body ?? "{}")) as { question?: string })
            .question ?? "",
        );
        return new Response(
          `event: done\ndata: ${JSON.stringify({ draft: answerDraft })}\n\n`,
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      return jsonResponse({});
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function startSession(): Promise<FakeWebSocket> {
    render(<GlassesInterviewScreen />);
    await screen.findByText("Even G2 に接続済み");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "開始" })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "開始" }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0];
    act(() => socket.accept());
    await waitFor(() => expect(hudText("status")).toContain("聞き取り中"));
    return socket;
  }

  it("sends every frame on one stream, whoever the glasses say is speaking", async () => {
    const socket = await startSession();
    expect(socket.protocols).toEqual([
      "realtime",
      "openai-insecure-api-key.ek_test",
    ]);
    expect(hud.micCalls.at(-1)).toEqual([true, "glasses"]);
    expect(screen.getByText("文字起こし: 聞き取り中")).toBeInTheDocument();
    expect(
      screen.getByText("まだ聞き取った声がありません。"),
    ).toBeInTheDocument();

    // 1 つの質問のあいだ、話者の判定が 1 フレームごとに入れ替わる。
    await speak(["self", "other", "other", "self"]);
    // 判定に関係なく、全フレームを同じ接続に送っている（最後の 0.4 秒はまだ送っていない）。
    expect(socket.count("input_audio_buffer.append")).toBe(
      6 + 24 + 36 - lookbackFrames,
    );
    // 言い終わりで 1 回だけ確定する。
    expect(socket.count("input_audio_buffer.commit")).toBe(1);

    act(() => socket.transcribe(draft.question));
    await waitFor(() => expect(hudText("body")).toContain("Q 学生時代に"));
    expect(calls).toContain("/api/generate-answer");
    expect(hudText("body")).toContain("私が学生時代に");
    // スマホの画面にも、聞き取った文が出る。
    expect(screen.getAllByText(draft.question).length).toBeGreaterThan(0);
    expect(
      screen.queryByText("まだ聞き取った声がありません。"),
    ).not.toBeInTheDocument();
  }, 20_000);

  it("keeps the answer on the glasses and catches up after the connection drops", async () => {
    const socket = await startSession();
    await speak(["other"]);
    act(() => socket.transcribe(draft.question));
    await waitFor(() => expect(hudText("body")).toContain("Q 学生時代に"));

    // 読んでいる途中で接続が切れる。回答案は消さず、状態だけを変える。
    act(() => socket.drop());
    await waitFor(() => expect(hudText("status")).toContain("つなぎ直し中"));
    expect(hudText("body")).toContain("Q 学生時代に");
    expect(screen.getByText(/文字起こし: つなぎ直し中/)).toBeInTheDocument();

    // 切れているあいだに届いた音声は、つなぎ直したあとで送る。
    await feed(10, otherVoice, ["other"]);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const next = FakeWebSocket.instances[1];
    expect(next.count("input_audio_buffer.append")).toBe(0);
    act(() => next.accept());
    await waitFor(() => expect(hudText("status")).toContain("聞き取り中"));
    expect(next.count("input_audio_buffer.append")).toBe(10);
    expect(hudText("body")).toContain("Q 学生時代に");
  }, 20_000);

  it("scrolls the answer as the wearer speaks, without needing the words to match", async () => {
    answerDraft = { ...draft, answer: longAnswer };
    const socket = await startSession();
    await speak(["other", "self", "other"]);
    act(() => socket.transcribe(draft.question));
    await waitFor(() => expect(hudText("footer")).toContain("全文 1/2"));
    const firstPage = hudText("body");

    // 相手が 30 秒話しても、回答案は送らない。
    pour(600, otherVoice, ["other", "self", "self", "other"]);
    await sleep(400);
    expect(hudText("footer")).toContain("全文 1/2");

    // 本人が 35 秒話す。文字起こしは 1 文字も返っていないが、話した時間で次のページへ送る。
    pour(700, ownVoice, ["self"]);
    await waitFor(() => expect(hudText("footer")).toContain("全文 2/2"));
    expect(hudText("body")).not.toBe(firstPage);
    // 状態の行の「回答」は、本人が話した時間（1 秒ごとに更新）。
    await waitFor(() => expect(hudText("status")).toMatch(/回答 0:3\d/), {
      timeout: 2500,
    });

    // 最後まで話しても、話しているあいだは回答案を消さない。
    pour(400, ownVoice, ["self"]);
    await sleep(400);
    expect(hudText("footer")).toContain("全文 2/2");
    // 話し終えて 2.5 秒たったら、質問を待つ表示に戻す。
    pour(14, 30, ["other"]);
    await waitFor(
      () => expect(hudText("body")).toContain("質問を待っています"),
      { timeout: 5000 },
    );
  }, 20_000);

  it("keeps the wearer's own voice out of question detection", async () => {
    const socket = await startSession();
    // 既定で、本人の声は質問の検知から外す。
    expect(
      screen.getByRole("checkbox", { name: /自分の声を質問の検知から外す/ }),
    ).toBeChecked();

    // 始まってしばらくは、雑音だけが届く。
    await feed(12, 30, ["other"]);
    // 本人の声（グラスの判定は self、声は大きい）。質問の形でも検知に回さない。
    await speak(["self", "self", "self", "self", "other"], ownVoice);
    // 話し始めと話し終わりで区切るので、本人の発話は前後の音声と混ざらない。
    expect(socket.count("input_audio_buffer.commit")).toBe(2);
    act(() =>
      socket.transcribe("御社の研修制度について教えていただけますか。"),
    );
    await sleep(300);
    expect(calls).not.toContain("/api/classify-question");
    // スマホの画面には出る。
    expect(
      screen.getByText("御社の研修制度について教えていただけますか。"),
    ).toBeInTheDocument();

    // 相手の声は小さい。グラスが 8 割を self と判定しても、本人の声とはみなさない。
    await speak(["self", "self", "self", "self", "other"]);
    act(() => socket.transcribe(draft.question));
    await waitFor(() => expect(calls).toContain("/api/classify-question"));
    await waitFor(() => expect(hudText("body")).toContain("Q 学生時代に"));
  }, 20_000);

  it("asks about the topic the wearer restates, even when the interviewer was not heard", async () => {
    const socket = await startSession();
    expect(
      screen.getByRole("checkbox", { name: "話題の言い直しで質問を出す" }),
    ).toBeChecked();

    // 面接官の質問は聞き取れなかった（文字起こしが空）。
    await speak(["other"]);
    act(() => socket.transcribe(""));
    // 本人が「挫折、そうですね」と言い直す。
    await speak(["self", "self", "self", "self", "other"], ownVoice);
    act(() => socket.transcribe("挫折、、そうですね、"));
    await waitFor(() =>
      expect(answerQuestions).toEqual([
        "これまでの挫折経験と、それをどう乗り越えたかを教えてください。",
      ]),
    );
    await waitFor(() => expect(hudText("body")).toContain("Q "));
  }, 20_000);

  it("redoes a transcript that came back empty for a long stretch of the interviewer's voice", async () => {
    retryText = draft.question;
    const socket = await startSession();
    // 面接官が 2 秒話したのに、文字起こしが空で返った（残響や BGM で落ちた）。
    await feed(6, 30, ["other"]);
    await feed(40, otherVoice, ["other", "self"]);
    await feed(36, 30, ["other"]);
    act(() => socket.transcribe(""));
    // 取っておいた音声を送り直し、その文字で質問を出す。
    await waitFor(() => expect(calls).toContain("/api/transcribe-audio"));
    await waitFor(() => expect(answerQuestions).toEqual([draft.question]));
    await waitFor(() => expect(hudText("body")).toContain("Q 学生時代に"));
  }, 20_000);

  it("does not take the interviewer's 「そうですね」 for a restated topic", async () => {
    const socket = await startSession();
    await speak(["other"]);
    act(() => socket.transcribe("そうですね、志望理由、"));
    await sleep(400);
    expect(answerQuestions).toEqual([]);
  }, 20_000);

  it("sends the wearer's speech to question detection when told not to separate it", async () => {
    render(<GlassesInterviewScreen />);
    await screen.findByText("Even G2 に接続済み");
    fireEvent.click(
      screen.getByRole("checkbox", { name: /自分の声を質問の検知から外す/ }),
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "開始" })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "開始" }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0];
    act(() => socket.accept());
    await waitFor(() => expect(hudText("status")).toContain("聞き取り中"));

    await speak(["self"], ownVoice);
    act(() => socket.transcribe(draft.question));
    await waitFor(() => expect(calls).toContain("/api/classify-question"));
  }, 20_000);

  it("reports a clear error when no path to the transcription works", async () => {
    render(<GlassesInterviewScreen />);
    await screen.findByText("Even G2 に接続済み");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "開始" })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "開始" }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    // WebSocket はつながらず、この環境には予備の経路（Web Audio）も無い。
    act(() => FakeWebSocket.instances[0].drop());
    // スマホの画面とグラスの両方に出る。
    expect(
      (await screen.findAllByText(/文字起こしに接続できませんでした/)).length,
    ).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "開始" })).toBeInTheDocument();
    expect(hud.micCalls.some(([open]) => open)).toBe(false);
  });

  it("falls back to the Web Audio path when the socket cannot connect", async () => {
    const startedAt = performance.now();
    const channel = {
      readyState: "open",
      sent: [] as string[],
      listeners: new Map<string, Array<(event: unknown) => void>>(),
      addEventListener(type: string, listener: (event: unknown) => void) {
        this.listeners.set(type, [
          ...(this.listeners.get(type) ?? []),
          listener,
        ]);
      },
      send(data: string) {
        this.sent.push(data);
      },
      close() {},
    };
    const scheduled: number[] = [];
    vi.stubGlobal(
      "AudioContext",
      class {
        state = "running";
        sampleRate = 48_000;
        get currentTime() {
          return (performance.now() - startedAt) / 1000;
        }
        createMediaStreamDestination() {
          const track = { readyState: "live", stop() {}, clone: () => track };
          return {
            stream: { getAudioTracks: () => [track], getTracks: () => [track] },
          };
        }
        createBuffer(_channels: number, length: number, rate: number) {
          return {
            duration: length / rate,
            getChannelData: () => new Float32Array(length),
          };
        }
        createBufferSource() {
          return {
            buffer: null,
            connect() {},
            start: (at: number) => scheduled.push(at),
          };
        }
        async resume() {}
        async close() {}
      },
    );
    vi.stubGlobal(
      "MediaStream",
      class {
        constructor(readonly tracks: unknown[] = []) {}
        getAudioTracks() {
          return this.tracks;
        }
        getTracks() {
          return this.tracks;
        }
      },
    );
    vi.stubGlobal(
      "RTCPeerConnection",
      class {
        addTrack() {}
        createDataChannel() {
          return channel;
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
      },
    );

    render(<GlassesInterviewScreen />);
    await screen.findByText("Even G2 に接続済み");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "開始" })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "開始" }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => FakeWebSocket.instances[0].drop());

    await waitFor(() => expect(hudText("status")).toContain("聞き取り中"));
    expect(screen.getByText(/予備の経路/)).toBeInTheDocument();
    expect(hud.micCalls.at(-1)).toEqual([true, "glasses"]);

    await speak(["self", "other"]);
    // 予備の経路でも、音声は分けずに全部流し、言い終わりで確定する。
    expect(scheduled.length).toBeGreaterThanOrEqual(40);
    expect(
      channel.sent.filter(
        (message) => JSON.parse(message).type === "input_audio_buffer.commit",
      ),
    ).toHaveLength(1);
    expect(FakeWebSocket.instances).toHaveLength(1);
  }, 20_000);
});
