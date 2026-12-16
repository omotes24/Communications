import { act, configure, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TranscriptItem } from "@/components/audio/use-realtime-transcription";
import {
  glassesTurnQuestion,
  useGlassesInterview,
} from "@/components/glasses/use-glasses-interview";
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

describe("glasses interview hook with a streamed question check", () => {
  const encoder = new TextEncoder();
  let classifyStream: ReadableStreamDefaultController<Uint8Array> | null;
  let classifyHeaders: Headers | null;
  let answerBodies: Array<Record<string, unknown>>;
  let answerSignal: AbortSignal | null;

  function sendEvent(event: string, data: unknown) {
    classifyStream?.enqueue(
      encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
    );
  }

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
    classifyStream = null;
    classifyHeaders = null;
    answerBodies = [];
    answerSignal = null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/storage") {
        return jsonResponse({ storage: defaultStorage });
      }
      if (url === "/api/classify-question") {
        classifyHeaders = new Headers(init?.headers);
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              classifyStream = controller;
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      if (url === "/api/generate-answer") {
        answerBodies.push(
          JSON.parse(String(init?.body)) as Record<string, unknown>,
        );
        answerSignal = init?.signal ?? null;
        return sseResponse();
      }
      return jsonResponse({});
    });
  });

  async function renderWithItems(text: string, answerFirst = false) {
    const view = renderHook(
      ({ items }: { items: TranscriptItem[] }) =>
        useGlassesInterview({ items, autoSubmit: true, answerFirst }),
      { initialProps: { items: [] as TranscriptItem[] } },
    );
    await waitFor(() => expect(view.result.current.ready).toBe(true));
    view.rerender({ items: [remoteItem("item-1", text)] });
    await waitFor(() => expect(classifyStream).not.toBeNull());
    return view;
  }

  it("shows the turn at the decision, before the rest of the check arrives", async () => {
    const view = await renderWithItems(
      "その経験の中で一番大変だったことは何ですかね。",
    );
    expect(classifyHeaders?.get("accept")).toBe("text/event-stream");
    expect(view.result.current.turns).toHaveLength(0);

    const question = "その経験の中で一番大変だったことは何ですか。";
    await act(async () => {
      sendEvent("decision", { isQuestion: true, question });
    });
    // 分類や理由はまだ届いていないが、もう出している。
    await waitFor(() => expect(view.result.current.turns).toHaveLength(1));
    expect(view.result.current.latestTurn).toMatchObject({
      classifiedQuestion: question,
      category: "other",
    });

    await act(async () => {
      sendEvent("done", {
        isQuestion: true,
        confidence: 0.95,
        question,
        category: "experience",
        requiresPersonalExample: true,
        reason: "",
      });
      classifyStream?.close();
    });
    await waitFor(() =>
      expect(view.result.current.latestTurn?.category).toBe("experience"),
    );
    view.unmount();
  });

  it("drops the turn at the decision when it is not a question", async () => {
    const view = await renderWithItems("声は聞こえていますか。");
    await waitFor(() => expect(answerBodies).toHaveLength(1));

    await act(async () => {
      sendEvent("decision", { isQuestion: false, question: "" });
    });
    await waitFor(() => expect(answerSignal?.aborted).toBe(true));
    expect(view.result.current.turns).toHaveLength(0);
    view.unmount();
  });

  it("uses the full check when no decision was sent first", async () => {
    const view = await renderWithItems("当社を志望された理由は何でしょうか。");
    await act(async () => {
      sendEvent("done", {
        isQuestion: true,
        confidence: 0.9,
        question: "当社を志望された理由は何でしょうか。",
        category: "motivation",
        requiresPersonalExample: false,
        reason: "",
      });
      classifyStream?.close();
    });
    await waitFor(() => expect(view.result.current.turns).toHaveLength(1));
    expect(view.result.current.latestTurn?.category).toBe("motivation");
    view.unmount();
  });

  it("shows the turn when the check ends without an answer", async () => {
    const view = await renderWithItems("当社を志望された理由は何でしょうか。");
    await act(async () => {
      sendEvent("error", { error: "判定に失敗しました" });
      classifyStream?.close();
    });
    await waitFor(() => expect(view.result.current.turns).toHaveLength(1));
    view.unmount();
  });

  it("asks for the answer before the points only when told to", async () => {
    const first = await renderWithItems("あなたの強みを教えてください。", true);
    await waitFor(() => expect(answerBodies).toHaveLength(1));
    expect(answerBodies[0].draftOrder).toBe("answer-first");
    first.unmount();

    classifyStream = null;
    const second = await renderWithItems("あなたの弱みを教えてください。");
    await waitFor(() => expect(answerBodies).toHaveLength(2));
    expect(answerBodies[1].draftOrder).toBeUndefined();
    second.unmount();
  });
});

describe("glasses interview hook when the question is cut out of an utterance", () => {
  // 句読点の無い文字起こし。質問は「どういうところだと思いますか？」だけが切り出される。
  const utterance =
    "はいありがとうございましたではですね〇〇さんは社会人と学生の違いってどういうところだと思いますか？";
  const cutQuestion = "どういうところだと思いますか？";
  const askedQuestion = "社会人と学生の違いは、どういうところだと思いますか？";
  let classifyBodies: Array<Record<string, unknown>>;
  let answerBodies: Array<Record<string, unknown>>;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
    classifyBodies = [];
    answerBodies = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/storage") {
        return jsonResponse({ storage: defaultStorage });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      if (url === "/api/classify-question") {
        classifyBodies.push(body);
        return jsonResponse({
          isQuestion: true,
          confidence: 0.95,
          question: body.transcript,
          category: "other",
          requiresPersonalExample: false,
          reason: "",
        });
      }
      if (url === "/api/generate-answer") {
        answerBodies.push(body);
        // 発話が添えてあれば、回答案の生成は発話から補った質問文を書く。
        const question = body.heardContext ? askedQuestion : body.question;
        const answer = "社会人と学生の違いは、責任の重さだと考えます。";
        return new Response(
          [
            // 質問文を書いている途中（まだ本文が無い）。
            `event: partial\ndata: ${JSON.stringify({ question: "社会人と" })}\n\n`,
            `event: partial\ndata: ${JSON.stringify({ question, answer: answer.slice(0, 8) })}\n\n`,
            `event: done\ndata: ${JSON.stringify({ draft: { ...draft, question, answer } })}\n\n`,
          ].join(""),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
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
    await waitFor(() => expect(answerBodies).toHaveLength(1));
    return view;
  }

  it("sends the utterance along with the question that was cut out of it", async () => {
    const view = await renderWithItems(utterance);
    // 回答案の生成には、切り出した質問と、質問を含む発話の両方が渡る。
    expect(answerBodies[0].question).toBe(cutQuestion);
    expect(answerBodies[0].heardContext).toBe(utterance);
    // 質問かどうかの判定は、これまでどおり切り出した質問だけで行う。
    expect(classifyBodies[0].transcript).toBe(cutQuestion);
    expect(classifyBodies[0]).not.toHaveProperty("heardContext");
    view.unmount();
  });

  it("shows the question the answer was written for", async () => {
    const view = await renderWithItems(utterance);
    await waitFor(() =>
      expect(view.result.current.latestTurn?.finalDraft).not.toBeNull(),
    );
    const turn = view.result.current.latestTurn;
    expect(turn?.question).toBe(cutQuestion);
    expect(turn?.heardContext).toBe(utterance);
    // 書きかけの「社会人と」ではなく、書き終えた質問文。
    expect(turn?.askedQuestion).toBe(askedQuestion);
    expect(turn ? glassesTurnQuestion(turn) : null).toBe(askedQuestion);
    view.unmount();
  });

  it("does not answer again when the wearer restates the topic of that question", async () => {
    const view = await renderWithItems(utterance);
    await waitFor(() =>
      expect(view.result.current.latestTurn?.askedQuestion).toBe(askedQuestion),
    );
    let result: string | undefined;
    act(() => {
      result = view.result.current.submitQuestionCue("社会人と学生の違い");
    });
    // 切り出した質問には話題の語が無いが、補った質問文にはある。同じ質問とみなす。
    expect(result).toBe("duplicate");
    expect(answerBodies).toHaveLength(1);
    view.unmount();
  });

  it("sends no utterance when the question is all that was said", async () => {
    const question = "あなたの強みを教えてください。";
    const view = await renderWithItems(`ありがとうございます。${question}`);
    expect(answerBodies[0].question).toBe(question);
    expect(answerBodies[0]).not.toHaveProperty("heardContext");
    await waitFor(() =>
      expect(view.result.current.latestTurn?.finalDraft).not.toBeNull(),
    );
    const turn = view.result.current.latestTurn;
    expect(turn?.askedQuestion).toBeNull();
    // 発話を添えていないときは、これまでどおり判定が整えた質問文を出す。
    expect(turn ? glassesTurnQuestion(turn) : null).toBe(question);
    view.unmount();
  });
});

describe("glasses interview hook showing a question cut out of an utterance", () => {
  const encoder = new TextEncoder();
  const utterance =
    "はいありがとうございましたではですね〇〇さんは社会人と学生の違いってどういうところだと思いますか？";
  const cutQuestion = "どういうところだと思いますか？";
  const askedQuestion = "社会人と学生の違いは、どういうところだと思いますか？";
  const answer = "社会人と学生の違いは、責任の重さだと考えます。";
  let classifyStream: ReadableStreamDefaultController<Uint8Array> | null;
  let answerStream: ReadableStreamDefaultController<Uint8Array> | null;

  function send(
    stream: ReadableStreamDefaultController<Uint8Array> | null,
    event: string,
    data: unknown,
  ) {
    stream?.enqueue(
      encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
    );
  }

  function eventStream(
    keep: (controller: ReadableStreamDefaultController<Uint8Array>) => void,
  ): Response {
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          keep(controller);
        },
      }),
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    );
  }

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
    classifyStream = null;
    answerStream = null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/storage") {
        return jsonResponse({ storage: defaultStorage });
      }
      if (url === "/api/classify-question") {
        return eventStream((controller) => {
          classifyStream = controller;
        });
      }
      if (url === "/api/generate-answer") {
        return eventStream((controller) => {
          answerStream = controller;
        });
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
    await waitFor(() => expect(classifyStream).not.toBeNull());
    await waitFor(() => expect(answerStream).not.toBeNull());
    return view;
  }

  const decision = { isQuestion: true, question: cutQuestion };

  it("waits for the question the answer was written for, then shows it once", async () => {
    const view = await renderWithItems(utterance);
    await act(async () => {
      send(classifyStream, "decision", decision);
    });
    // 質問だと分かったが、補った質問文がまだ無い。切り出した質問のままでは出さない。
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(view.result.current.turns).toHaveLength(0);

    await act(async () => {
      // 質問文を書いている途中。まだ出さない。
      send(answerStream, "partial", { question: "社会人と" });
    });
    expect(view.result.current.turns).toHaveLength(0);

    await act(async () => {
      send(answerStream, "partial", {
        question: askedQuestion,
        answer: answer.slice(0, 6),
      });
    });
    // 待ち時間（0.6 秒）が切れるのを待たず、届いたところで出す。
    await waitFor(() => expect(view.result.current.turns).toHaveLength(1), {
      timeout: 250,
    });
    const turn = view.result.current.latestTurn;
    expect(turn ? glassesTurnQuestion(turn) : null).toBe(askedQuestion);
    expect(turn?.draft.answer).toBe(answer.slice(0, 6));
    view.unmount();
  });

  it("shows the turn at the decision when the answer has already written its question", async () => {
    const view = await renderWithItems(utterance);
    await act(async () => {
      send(answerStream, "partial", {
        question: askedQuestion,
        answer: answer.slice(0, 6),
      });
    });
    // 判定がまだなので、出していない。
    expect(view.result.current.turns).toHaveLength(0);
    await act(async () => {
      send(classifyStream, "decision", decision);
    });
    // 待たずに出す。
    await waitFor(() => expect(view.result.current.turns).toHaveLength(1), {
      timeout: 250,
    });
    const turn = view.result.current.latestTurn;
    expect(turn ? glassesTurnQuestion(turn) : null).toBe(askedQuestion);
    view.unmount();
  });

  it("stops waiting after a moment and shows the question as it was checked", async () => {
    const view = await renderWithItems(utterance);
    await act(async () => {
      send(classifyStream, "decision", {
        isQuestion: true,
        question: "どういうところだと思いますか。",
      });
    });
    expect(view.result.current.turns).toHaveLength(0);
    // 回答案が遅れている。0.6 秒待ったら、判定が整えた質問文で出す
    // （判定の時間切れの 2.5 秒までは待たない）。
    await waitFor(() => expect(view.result.current.turns).toHaveLength(1), {
      timeout: 1500,
    });
    const shown = view.result.current.latestTurn;
    expect(shown ? glassesTurnQuestion(shown) : null).toBe(
      "どういうところだと思いますか。",
    );
    // あとから届いたら、補った質問文に替える。
    await act(async () => {
      send(answerStream, "partial", {
        question: askedQuestion,
        answer: answer.slice(0, 6),
      });
    });
    const later = view.result.current.latestTurn;
    expect(later ? glassesTurnQuestion(later) : null).toBe(askedQuestion);
    view.unmount();
  });

  it("shows the turn when the answer ends without writing anything", async () => {
    const view = await renderWithItems(utterance);
    await act(async () => {
      send(classifyStream, "decision", decision);
    });
    expect(view.result.current.turns).toHaveLength(0);
    await act(async () => {
      send(answerStream, "error", { error: "混雑しています" });
      answerStream?.close();
    });
    await waitFor(() => expect(view.result.current.turns).toHaveLength(1), {
      timeout: 250,
    });
    expect(view.result.current.latestTurn?.error).toBe("混雑しています");
    view.unmount();
  });

  it("still drops the turn when it is not a question", async () => {
    const view = await renderWithItems(utterance);
    await act(async () => {
      send(answerStream, "partial", {
        question: askedQuestion,
        answer: answer.slice(0, 6),
      });
      send(classifyStream, "decision", { isQuestion: false, question: "" });
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(view.result.current.turns).toHaveLength(0);
    view.unmount();
  });

  it("does not wait when the question is all that was said", async () => {
    const view = await renderWithItems("あなたの強みを教えてください。");
    await act(async () => {
      send(classifyStream, "decision", {
        isQuestion: true,
        question: "あなたの強みを教えてください。",
      });
    });
    // 回答案がまだ 1 文字も届いていなくても、すぐ出す（これまでどおり）。
    await waitFor(() => expect(view.result.current.turns).toHaveLength(1), {
      timeout: 300,
    });
    view.unmount();
  });
});
