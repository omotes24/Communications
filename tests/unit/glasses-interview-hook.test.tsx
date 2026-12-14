import { act, configure, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TranscriptItem } from "@/components/audio/use-realtime-transcription";
import { useGlassesInterview } from "@/components/glasses/use-glasses-interview";
import { defaultStorage } from "@/lib/storage/browser-store";

// 実時間のタイマーで動かす試験。CI の遅い実行環境でも待ち切れるよう、waitFor の上限を
// 既定の 1 秒から延ばす（条件が揃えばすぐ返るので、通るときにかかる時間は変わらない）。
configure({ asyncUtilTimeout: 5000 });

const draft = {
  question: "学生時代に力を入れたことを教えてください。",
  talkingPoints: ["結論", "経緯", "入社後"],
  answer: "私が学生時代に最も力を入れたのは、検知システムの社会実装です。",
  evidenceUsed: [],
  missingInformation: [],
  caution: null,
};

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function sseResponse(): Response {
  return new Response(
    [
      `event: partial\ndata: ${JSON.stringify({ answer: draft.answer.slice(0, 12) })}\n\n`,
      `event: done\ndata: ${JSON.stringify({ draft })}\n\n`,
    ].join(""),
    { status: 200, headers: { "Content-Type": "text/event-stream" } },
  );
}

function remoteItem(id: string, text: string): TranscriptItem {
  return { id, source: "remote", text, final: true, createdAt: Date.now() };
}

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("glasses interview hook", () => {
  let calls: string[];
  let classifyGate: Deferred<Response>;
  let answerSignal: AbortSignal | null;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
    calls = [];
    classifyGate = deferred<Response>();
    answerSignal = null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/storage") {
        return jsonResponse({ storage: defaultStorage });
      }
      calls.push(url);
      if (url === "/api/classify-question") {
        return classifyGate.promise;
      }
      if (url === "/api/generate-answer") {
        answerSignal = init?.signal ?? null;
        return sseResponse();
      }
      return jsonResponse({});
    });
  });

  async function renderWithItems(text: string) {
    const view = renderHook(
      ({ items }: { items: TranscriptItem[] }) =>
        useGlassesInterview({ items, autoSubmit: true }),
      { initialProps: { items: [] as TranscriptItem[] } },
    );
    await waitFor(() => expect(view.result.current.ready).toBe(true));
    view.rerender({ items: [remoteItem("item-1", text)] });
    return view;
  }

  function classification(isQuestion: boolean, question: string): Response {
    return jsonResponse({
      isQuestion,
      confidence: 0.95,
      question,
      category: isQuestion ? "experience" : "other",
      requiresPersonalExample: isQuestion,
      reason: "",
    });
  }

  it("starts the answer without waiting for the question check", async () => {
    const view = await renderWithItems(
      "その経験の中で一番大変だったことは何ですかね。",
    );

    // 判定がまだ返っていなくても、回答案の生成は始まっている。
    await waitFor(() =>
      expect(calls).toEqual(
        expect.arrayContaining([
          "/api/classify-question",
          "/api/generate-answer",
        ]),
      ),
    );
    // 判定が返るまでは、画面にもグラスにも出さない。
    expect(view.result.current.turns).toHaveLength(0);

    await act(async () => {
      classifyGate.resolve(
        classification(true, "その経験の中で一番大変だったことは何ですか。"),
      );
    });
    await waitFor(() => expect(view.result.current.turns).toHaveLength(1));
    const turn = view.result.current.latestTurn;
    expect(turn?.classifiedQuestion).toBe(
      "その経験の中で一番大変だったことは何ですか。",
    );
    await waitFor(() =>
      expect(view.result.current.latestTurn?.finalDraft?.answer).toBe(
        draft.answer,
      ),
    );
    view.unmount();
  });

  it("drops the turn and stops the answer when it is not a question", async () => {
    const view = await renderWithItems("声は聞こえていますか。");
    await waitFor(() => expect(calls).toContain("/api/generate-answer"));

    await act(async () => {
      classifyGate.resolve(classification(false, "声は聞こえていますか。"));
    });
    await waitFor(() => expect(answerSignal?.aborted).toBe(true));
    expect(view.result.current.turns).toHaveLength(0);
    expect(view.result.current.latestTurn).toBeNull();
    view.unmount();
  });

  it("shows the turn anyway when the question check does not answer in time", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const view =
        await renderWithItems("当社を志望された理由は何でしょうか。");
      await waitFor(() => expect(calls).toContain("/api/generate-answer"));
      expect(view.result.current.turns).toHaveLength(0);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2600);
      });
      await waitFor(() => expect(view.result.current.turns).toHaveLength(1));
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not treat a backchannel as a question at all", async () => {
    const view = await renderWithItems("ああ、そうなんですか。");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls).toHaveLength(0);
    expect(view.result.current.turns).toHaveLength(0);
    view.unmount();
  });

  it("accepts a short follow-up question", async () => {
    const view = await renderWithItems("具体的には？");
    await waitFor(() => expect(calls).toContain("/api/generate-answer"));
    await act(async () => {
      classifyGate.resolve(classification(true, "具体的には？"));
    });
    await waitFor(() => expect(view.result.current.turns).toHaveLength(1));
    view.unmount();
  });
});

describe("glasses interview hook on a single audio stream", () => {
  const followUp = "具体的にはどんな工夫をしましたか？";
  let calls: string[];

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
    calls = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/storage") {
        return jsonResponse({ storage: defaultStorage });
      }
      calls.push(url);
      if (url === "/api/classify-question") {
        const body = JSON.parse(String(init?.body)) as { transcript: string };
        return jsonResponse({
          isQuestion: true,
          confidence: 0.95,
          question: body.transcript,
          category: "experience",
          requiresPersonalExample: true,
          reason: "",
        });
      }
      if (url === "/api/generate-answer") {
        return sseResponse();
      }
      return jsonResponse({});
    });
  });

  it("follows the wearer reading the answer and still catches the next question", async () => {
    // 相手の質問も、回答案を読み上げる自分の声も、同じ 1 本の文字起こしに入ってくる。
    const base = Date.now();
    const at = (id: string, text: string, afterMs: number): TranscriptItem => ({
      id,
      source: "remote",
      text,
      final: true,
      createdAt: base + afterMs,
    });
    const view = renderHook(
      ({ items }: { items: TranscriptItem[] }) =>
        useGlassesInterview({ items, autoSubmit: true }),
      { initialProps: { items: [] as TranscriptItem[] } },
    );
    await waitFor(() => expect(view.result.current.ready).toBe(true));

    const question = at("q1", draft.question, 0);
    view.rerender({ items: [question] });
    await waitFor(() =>
      expect(view.result.current.latestTurn?.finalDraft?.answer).toBe(
        draft.answer,
      ),
    );
    expect(view.result.current.turns).toHaveLength(1);
    const callsAfterFirst = calls.length;

    // 回答案を読み上げる声。質問としては扱わず、読み上げ位置の追跡に回す。
    const reading = at("r1", "私が学生時代に最も力を入れたのは", 4_000);
    view.rerender({ items: [reading, question] });
    await waitFor(() =>
      expect(view.result.current.ownReadingText).toContain(
        "最も力を入れたのは",
      ),
    );
    const readingEnd = at("r2", "検知システムの社会実装です。", 8_000);
    view.rerender({ items: [readingEnd, reading, question] });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(calls.length).toBe(callsAfterFirst);
    expect(view.result.current.turns).toHaveLength(1);

    // 続けて相手が次の質問をする。
    view.rerender({
      items: [at("q2", followUp, 12_000), readingEnd, reading, question],
    });
    await waitFor(() => expect(view.result.current.turns).toHaveLength(2));
    expect(view.result.current.latestTurn?.question).toBe(followUp);
    view.unmount();
  });
});

describe("glasses interview hook when the wearer restates the topic", () => {
  let answerQuestions: string[];

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
    answerQuestions = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/storage") {
        return jsonResponse({ storage: defaultStorage });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        transcript?: string;
        question?: string;
      };
      if (url === "/api/classify-question") {
        return jsonResponse({
          isQuestion: true,
          confidence: 0.95,
          question: body.transcript,
          category: "experience",
          requiresPersonalExample: true,
          reason: "",
        });
      }
      if (url === "/api/generate-answer") {
        answerQuestions.push(body.question ?? "");
        return sseResponse();
      }
      return jsonResponse({});
    });
  });

  async function renderReady(items: TranscriptItem[] = []) {
    const view = renderHook(
      ({ items: current }: { items: TranscriptItem[] }) =>
        useGlassesInterview({ items: current, autoSubmit: true }),
      { initialProps: { items } },
    );
    await waitFor(() => expect(view.result.current.ready).toBe(true));
    return view;
  }

  it("asks the standard question for a restated topic, once", async () => {
    const view = await renderReady();
    let result: string | undefined;
    act(() => {
      result = view.result.current.submitQuestionCue("挫折");
    });
    expect(result).toBe("submitted");
    const question =
      "これまでの挫折経験と、それをどう乗り越えたかを教えてください。";
    await waitFor(() =>
      expect(view.result.current.latestTurn).toMatchObject({
        source: "self-cue",
        question,
        cueTopic: "挫折",
        pending: false,
      }),
    );
    expect(answerQuestions).toEqual([question]);

    // 同じ話題をもう一度言っても、出し直さない。
    act(() => {
      result = view.result.current.submitQuestionCue("挫折");
    });
    expect(result).toBe("duplicate");
    // 続けて答え始めた「そうですね、趣味と言いますか」も、すぐには別の質問にしない。
    act(() => {
      result = view.result.current.submitQuestionCue("趣味");
    });
    expect(result).toBe("cooldown");
    expect(view.result.current.turns).toHaveLength(1);
    view.unmount();
  });

  it("lets the restated topic win over a question that was heard wrong", async () => {
    const view = await renderReady();
    // 聞き違えた質問（話題の「目標」が入っていない）が出ている。
    const misheard = remoteItem(
      "item-1",
      "その前提に含めてお話しいただけるでしょうか？",
    );
    view.rerender({ items: [misheard] });
    await waitFor(() => expect(answerQuestions).toHaveLength(1));
    let result: string | undefined;
    act(() => {
      result = view.result.current.submitQuestionCue("目標と前提");
    });
    expect(result).toBe("submitted");
    await waitFor(() => expect(answerQuestions).toHaveLength(2));
    expect(view.result.current.latestTurn?.source).toBe("self-cue");
    view.unmount();
  });

  it("does not ask again when the question on screen already has the topic", async () => {
    const view = await renderReady();
    view.rerender({
      items: [remoteItem("item-1", "就活の軸とその理由を教えてください。")],
    });
    await waitFor(() => expect(answerQuestions).toHaveLength(1));
    let result: string | undefined;
    act(() => {
      result = view.result.current.submitQuestionCue("就活の軸");
    });
    expect(result).toBe("duplicate");
    view.unmount();
  });

  it("uses what the interviewer was heard saying, when it matches the topic", async () => {
    // 言い終わる前に途切れた質問（質問として検知されない）。
    const heard = "今まで何か挫折経験って言われるものは";
    const view = await renderReady([remoteItem("item-1", heard)]);
    act(() => {
      view.result.current.submitQuestionCue("挫折");
    });
    await waitFor(() => expect(answerQuestions).toEqual([heard]));
    view.unmount();
  });

  it("asks the interviewer's next question even when it shares a word with the restated topic", async () => {
    const view = await renderReady();
    act(() => {
      view.result.current.submitQuestionCue("目標と前提");
    });
    await waitFor(() => expect(answerQuestions).toHaveLength(1));
    // 15 秒後、面接官が次の質問をした（「目標」だけが言い直した話題と重なる）。
    const later = Date.now() + 15_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => later);
    const next = "その目標を達成するために、どういう取り組みをしましたか？";
    view.rerender({ items: [remoteItem("item-2", next)] });
    await waitFor(() => expect(answerQuestions).toHaveLength(2));
    expect(answerQuestions[1]).toContain("取り組み");
    clock.mockRestore();
    view.unmount();
  });

  it("does not answer the same question again when the interviewer's words arrive later", async () => {
    const view = await renderReady();
    act(() => {
      view.result.current.submitQuestionCue("志望理由");
    });
    await waitFor(() => expect(answerQuestions).toHaveLength(1));
    // 面接官の声の文字起こしが、言い直しのあとから届いた。
    view.rerender({
      items: [remoteItem("item-2", "当社を志望した理由を教えてください。")],
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(answerQuestions).toHaveLength(1);
    expect(view.result.current.turns).toHaveLength(1);
    view.unmount();
  });
});
