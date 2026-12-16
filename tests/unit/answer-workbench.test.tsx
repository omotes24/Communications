import {
  act,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AnswerWorkbench } from "@/components/answer/AnswerWorkbench";
import { defaultStorage } from "@/lib/storage/browser-store";

configure({ asyncUtilTimeout: 5000 });

const answer = "私が学生時代に最も力を入れたのは、塾講師のアルバイトです。";
const completedQuestion =
  "社会人と学生の違いは、どういうところだと思いますか？";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function answerResponse(question: string): Response {
  const draft = {
    question,
    answer,
    talkingPoints: ["結論", "工夫", "成果"],
    evidenceUsed: [],
    missingInformation: [],
    caution: null,
  };
  return new Response(
    [
      `event: partial\ndata: ${JSON.stringify({ answer: answer.slice(0, 10) })}\n\n`,
      `event: done\ndata: ${JSON.stringify({ draft })}\n\n`,
    ].join(""),
    { status: 200, headers: { "Content-Type": "text/event-stream" } },
  );
}

function classification(question: string, category = "experience") {
  return {
    isQuestion: true,
    confidence: 0.95,
    question,
    category,
    requiresPersonalExample: true,
    reason: "",
  };
}

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("answer workbench", () => {
  let classifyGates: Array<Deferred<Response>>;
  let classifyRequests: Array<{ accept: string | null; transcript: string }>;
  let answerRequests: Array<Record<string, unknown>>;
  let answerSignals: AbortSignal[];

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
    classifyGates = [];
    classifyRequests = [];
    answerRequests = [];
    answerSignals = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/storage") {
        return jsonResponse({ storage: defaultStorage });
      }
      if (url === "/api/classify-question") {
        const body = JSON.parse(String(init?.body)) as { transcript: string };
        classifyRequests.push({
          accept: new Headers(init?.headers).get("accept"),
          transcript: body.transcript,
        });
        const gate = deferred<Response>();
        classifyGates.push(gate);
        return gate.promise;
      }
      if (url === "/api/generate-answer") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        answerRequests.push(body);
        if (init?.signal) {
          answerSignals.push(init.signal);
        }
        // 面接官の発話が添えてあれば、回答案の生成は発話から補った質問文を書く。
        return answerResponse(
          body.heardContext ? completedQuestion : String(body.question),
        );
      }
      return jsonResponse({});
    });
  });

  async function ask(question: string) {
    const input = await screen.findByLabelText(/手動質問入力|Manual question/);
    fireEvent.change(input, { target: { value: question } });
    const button = screen.getByRole("button", {
      name: /回答案を作成|Create answer/,
    });
    await waitFor(() => expect(button).toBeEnabled());
    // 保存済みのスロットの読み込みが終わってから送る。
    await waitFor(() => {
      fireEvent.click(button);
      expect(classifyRequests.length).toBeGreaterThan(0);
    });
  }

  it("starts the answer without waiting for the question check", async () => {
    render(<AnswerWorkbench mode="support" />);
    await ask("学生時代に力を入れたことを教えてください。");

    // 判定はまだ返っていないが、回答案はもう出ている。
    expect(await screen.findByText(answer)).toBeInTheDocument();
    expect(classifyRequests).toEqual([
      {
        accept: "text/event-stream",
        transcript: "学生時代に力を入れたことを教えてください。",
      },
    ]);
    expect(answerRequests).toHaveLength(1);
    expect(answerRequests[0]).toMatchObject({
      question: "学生時代に力を入れたことを教えてください。",
      category: "other",
      // 画面に出すのは本文だけなので、本文を先に書かせる。
      draftOrder: "answer-first",
    });
    // 手で入れた質問には、面接官の発話は添えない。
    expect(answerRequests[0]).not.toHaveProperty("heardContext");

    await act(async () => {
      classifyGates[0].resolve(
        jsonResponse(
          classification("学生時代に力を入れたことを教えてください。"),
        ),
      );
    });
    expect(screen.getByText(answer)).toBeInTheDocument();
  });

  it("still answers when the question check fails", async () => {
    render(<AnswerWorkbench mode="support" />);
    await ask("あなたの強みを教えてください。");
    await act(async () => {
      classifyGates[0].resolve(jsonResponse({ error: "混雑しています" }, 500));
    });

    expect(await screen.findByText(answer)).toBeInTheDocument();
    expect(screen.queryByText("質問判定に失敗しました")).toBeNull();
  });

  it("waits for the translated question in an English interview", async () => {
    render(<AnswerWorkbench mode="support" answerLanguage="en" />);
    await ask("Tell me about a time you led a team.");

    // 日本語訳が返るまでは、回答案の生成を始めない。
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(answerRequests).toHaveLength(0);

    await act(async () => {
      classifyGates[0].resolve(
        jsonResponse(
          classification(
            "チームを率いた経験について教えてください。",
            "management",
          ),
        ),
      );
    });
    await waitFor(() => expect(answerRequests).toHaveLength(1));
    expect(answerRequests[0]).toMatchObject({
      question: "チームを率いた経験について教えてください。",
      category: "management",
      answerLanguage: "en",
    });
    expect(
      await screen.findByText("チームを率いた経験について教えてください。"),
    ).toBeInTheDocument();
  });

  it("drops a detected question that is the same as one already shown", async () => {
    const first = "学生時代に力を入れたことを教えてください。";
    const view = render(
      <AnswerWorkbench
        mode="support"
        autoSource="remote-audio"
        autoGenerate
        autoRunId="run-1"
        initialQuestion={first}
      />,
    );
    await waitFor(() => expect(answerRequests).toHaveLength(1));
    await act(async () => {
      classifyGates[0].resolve(jsonResponse(classification(first)));
    });
    expect(await screen.findByText(answer)).toBeInTheDocument();
    expect(screen.getAllByRole("article")).toHaveLength(1);

    // 同じ質問が、聞き取りの揺れで少し違う文面になって届いた。判定が整えた文は同じ。
    view.rerender(
      <AnswerWorkbench
        mode="support"
        autoSource="remote-audio"
        autoGenerate
        autoRunId="run-2"
        initialQuestion="えっと、ガクチカについてお聞かせ願えますでしょうか"
      />,
    );
    await waitFor(() => expect(answerRequests).toHaveLength(2));
    await act(async () => {
      classifyGates[1].resolve(jsonResponse(classification(first)));
    });
    await waitFor(() => expect(answerSignals[1]?.aborted).toBe(true));
    expect(screen.getAllByRole("article")).toHaveLength(1);
  });

  it("drops a detected utterance that turns out not to be a question", async () => {
    // 面接官の自己紹介。「お願いします」で終わるので、質問の形をした文として拾われる。
    const statement =
      "新卒採用を担当しております佐藤と申します。本日はよろしくお願いします。";
    render(
      <AnswerWorkbench
        mode="support"
        autoSource="remote-audio"
        autoGenerate
        autoRunId="run-1"
        initialQuestion={statement}
      />,
    );
    await waitFor(() => expect(answerRequests).toHaveLength(1));
    expect(await screen.findByRole("article")).toBeInTheDocument();
    await act(async () => {
      classifyGates[0].resolve(
        jsonResponse({ ...classification(""), isQuestion: false }),
      );
    });
    // 質問ではないと分かったら、回答案の生成を止めて、画面からも消す。
    await waitFor(() => expect(answerSignals[0]?.aborted).toBe(true));
    expect(screen.queryByRole("article")).toBeNull();
  });

  it("keeps a typed question even when the check says it is not a question", async () => {
    render(<AnswerWorkbench mode="support" />);
    await ask("よろしくお願いします");
    await act(async () => {
      classifyGates[0].resolve(
        jsonResponse({ ...classification(""), isQuestion: false }),
      );
    });
    expect(await screen.findByText(answer)).toBeInTheDocument();
    expect(answerSignals[0]?.aborted).toBe(false);
  });

  it("drops a detected utterance in an English interview before answering it", async () => {
    render(
      <AnswerWorkbench
        mode="support"
        answerLanguage="en"
        autoSource="remote-audio"
        autoGenerate
        autoRunId="run-1"
        initialQuestion="Thanks for joining us today, nice to meet you."
      />,
    );
    await waitFor(() => expect(classifyRequests).toHaveLength(1));
    await act(async () => {
      classifyGates[0].resolve(
        jsonResponse({ ...classification(""), isQuestion: false }),
      );
    });
    await waitFor(() => expect(screen.queryByRole("article")).toBeNull());
    expect(answerRequests).toHaveLength(0);
  });

  it("sends the interviewer's utterance with a question cut out of it", async () => {
    const cut = "どういうところだと思いますか？";
    const utterance =
      "はいありがとうございましたではですね〇〇さんは社会人と学生の違いってどういうところだと思いますか？";
    render(
      <AnswerWorkbench
        mode="support"
        autoSource="remote-audio"
        autoGenerate
        autoRunId="run-1"
        initialQuestion={cut}
        initialHeardContext={utterance}
      />,
    );
    await waitFor(() => expect(answerRequests).toHaveLength(1));
    expect(answerRequests[0]).toMatchObject({
      question: cut,
      heardContext: utterance,
    });
    await act(async () => {
      classifyGates[0].resolve(jsonResponse(classification(cut)));
    });
    // 画面の質問は、切り出した文ではなく、回答案が答えた質問文になる。
    const turn = within(await screen.findByRole("article"));
    expect(await turn.findByText(completedQuestion)).toBeInTheDocument();
    expect(turn.queryByText(cut)).toBeNull();

    // 出し直すときも、同じ発話を添える。
    const regenerate = await screen.findByRole("button", { name: "再生成" });
    await waitFor(() => expect(regenerate).toBeEnabled());
    fireEvent.click(regenerate);
    await waitFor(() => expect(answerRequests).toHaveLength(2));
    expect(answerRequests[1]).toMatchObject({
      question: cut,
      heardContext: utterance,
    });
  });

  it("answers again when asked to regenerate a detected question", async () => {
    const question = "学生時代に力を入れたことを教えてください。";
    render(
      <AnswerWorkbench
        mode="support"
        autoSource="remote-audio"
        autoGenerate
        autoRunId="run-1"
        initialQuestion={question}
      />,
    );
    await waitFor(() => expect(answerRequests).toHaveLength(1));
    await act(async () => {
      classifyGates[0].resolve(jsonResponse(classification(question)));
    });
    const regenerate = await screen.findByRole("button", { name: "再生成" });
    await waitFor(() => expect(regenerate).toBeEnabled());

    fireEvent.click(regenerate);
    await waitFor(() => expect(answerRequests).toHaveLength(2));
    expect(answerRequests[1].question).toBe(question);
  });
});
