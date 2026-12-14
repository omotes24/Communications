import { describe, expect, it } from "vitest";

import {
  charWidthPx,
  clampHudLines,
  cleanHudText,
  formatHudClock,
  formatHudEmphasis,
  paginateHudLines,
  textWidthPx,
  truncateHudLine,
  wrapHudText,
} from "@/lib/glasses/hud-text";
import {
  buildHudFrame,
  buildMemoPages,
  buildScriptPages,
  buildSummaryPage,
  buildTurnScript,
  HUD_BODY_LINES,
  HUD_BODY_TEXT_WIDTH,
  hudRegions,
  scriptPageCount,
  scriptPageForLine,
  scriptPageStartLine,
  stepHudPageIndex,
  type HudMemo,
  type HudState,
  type HudTurn,
} from "@/lib/glasses/hud-view";

const longAnswer =
  "私が学生時代に最も力を入れたのは、**野生動物の出没を検知するシステムの社会実装**です。山形県鶴岡市の自治体所有地で、現地の方へのヒアリングから始め、設置の許可調整、端末内で完結する推論の実装、画像の整理と運用の改善までを一貫して担当しました。特に意識したのは、精度の高い仕組みを作って終わりにせず、現場の方が判断に使える状態まで持っていくことです。この経験で培った**課題を聞き取り形にする力**を、御社でも活かしたいと考えています。";

const turn: HudTurn = {
  question:
    "学生時代に最も力を入れたことを、具体的なエピソードを交えて教えてください。",
  talkingPoints: [
    "結論: 野生動物検知システムの社会実装",
    "現地ヒアリングから許可調整、運用改善まで一貫して担当",
    "入社後は課題を聞き取り形にする力で貢献",
  ],
  answer: longAnswer,
  loading: false,
  error: null,
};

const baseState: HudState = {
  phase: "listening",
  sessionSeconds: 75,
  answerSeconds: 0,
  questionCount: 0,
  turn: null,
  view: "script",
  memo: null,
  pageIndex: 0,
  message: null,
};

const memo: HudMemo = {
  title: "横浜銀行（データサイエンスコース）",
  points: [
    "地域の中小企業の資金繰りをデータで支える、という軸で志望理由を話す",
    "野生動物検知の社会実装を、現場の課題を聞き取って形にした経験として使う",
    "逆質問はデータ人材の育成と配属の決まり方を聞く",
  ],
};

describe("hud text", () => {
  it("measures full-width and ASCII glyphs with the G2 font metrics", () => {
    expect(charWidthPx("あ")).toBe(20);
    expect(charWidthPx("漢")).toBe(20);
    expect(charWidthPx("①")).toBe(20);
    expect(charWidthPx("▼")).toBe(20);
    expect(charWidthPx("A")).toBe(14);
    expect(charWidthPx(" ")).toBe(5);
    expect(textWidthPx("Q1 01:23")).toBe(73);
  });

  it("wraps Japanese text so that no line exceeds the width", () => {
    const lines = wrapHudText(longAnswer, HUD_BODY_TEXT_WIDTH);
    expect(lines.length).toBeGreaterThan(5);
    for (const line of lines) {
      expect(textWidthPx(line)).toBeLessThanOrEqual(HUD_BODY_TEXT_WIDTH);
    }
    expect(lines.join("")).toBe(longAnswer);
  });

  it("fits 28 full-width characters on one body line", () => {
    expect(wrapHudText("あ".repeat(28), HUD_BODY_TEXT_WIDTH)).toHaveLength(1);
    expect(wrapHudText("あ".repeat(29), HUD_BODY_TEXT_WIDTH)).toHaveLength(2);
  });

  it("does not start a line with closing punctuation", () => {
    const lines = wrapHudText(`${"あ".repeat(28)}。続き`, HUD_BODY_TEXT_WIDTH);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("あ".repeat(27));
    expect(lines[1]).toBe("あ。続き");
  });

  it("does not end a line with an opening bracket", () => {
    const lines = wrapHudText(
      `${"あ".repeat(27)}「引用」`,
      HUD_BODY_TEXT_WIDTH,
    );
    expect(lines[0]).toBe("あ".repeat(27));
    expect(lines[1]).toBe("「引用」");
  });

  it("keeps ASCII words together and breaks at spaces", () => {
    const lines = wrapHudText("machine learning ".repeat(8).trim(), 300);
    for (const line of lines) {
      expect(textWidthPx(line)).toBeLessThanOrEqual(300);
      expect(line.startsWith(" ")).toBe(false);
      expect(line.endsWith(" ")).toBe(false);
    }
    expect(lines.join(" ")).toBe("machine learning ".repeat(8).trim());
  });

  it("keeps explicit newlines", () => {
    expect(wrapHudText("一行目\n二行目", HUD_BODY_TEXT_WIDTH)).toEqual([
      "一行目",
      "二行目",
    ]);
  });

  it("truncates a single line with an ellipsis inside the width", () => {
    const text = truncateHudLine("あ".repeat(40), 200);
    expect(text.endsWith("…")).toBe(true);
    expect(textWidthPx(text)).toBeLessThanOrEqual(200);
    expect(truncateHudLine("短い", 200)).toBe("短い");
  });

  it("fixes characters the glasses cannot show", () => {
    expect(cleanHudText("ｺﾝｻﾙﾃｨﾝｸﾞ業界")).toBe("コンサルティング業界");
    expect(cleanHudText("志望\u200b動機\ufffd\ufe0f")).toBe("志望動機");
    expect(cleanHudText("1 行目\n2 行目")).toBe("1 行目\n2 行目");
    // 生成の途中で切れたエスケープの残り。
    expect(cleanHudText("私の強みは\\")).toBe("私の強みは");
    expect(cleanHudText("私の強みは\\u30")).toBe("私の強みは");
  });

  it("clamps lines and marks the cut", () => {
    const lines = ["一", "二", "三"];
    expect(clampHudLines(lines, 3, 200)).toEqual(lines);
    expect(clampHudLines(lines, 2, 200)).toEqual(["一", "二…"]);
  });

  it("paginates, converts emphasis, and formats the clock", () => {
    expect(paginateHudLines(["a", "b", "c"], 2)).toEqual([["a", "b"], ["c"]]);
    expect(paginateHudLines([], 2)).toEqual([[]]);
    expect(formatHudEmphasis("私の**強み**は")).toBe("私の【強み】は");
    // 生成の途中では、閉じていない印や半分だけ届いた印が残らない。
    expect(formatHudEmphasis("まとめ上げ**ました")).toBe("まとめ上げました");
    expect(formatHudEmphasis("私の**強み**は*")).toBe("私の【強み】は");
    expect(formatHudClock(75)).toBe("1:15");
    expect(formatHudClock(0)).toBe("0:00");
  });
});

describe("hud view", () => {
  it("lays the three regions out inside 576x288 without overlap", () => {
    const { status, body, footer } = hudRegions;
    expect(status.yPosition + status.height).toBeLessThanOrEqual(
      body.yPosition,
    );
    expect(body.yPosition + body.height).toBeLessThanOrEqual(footer.yPosition);
    expect(footer.yPosition + footer.height).toBeLessThanOrEqual(288);
    expect(HUD_BODY_LINES).toBe(8);
  });

  it("shows a plain waiting line and never the raw transcript", () => {
    const frame = buildHudFrame(baseState);
    expect(frame.status).toBe("● 聞き取り中   1:15");
    expect(frame.body).toBe("質問を待っています…");
    expect(frame.footer).toBe("タップ:停止   2回:終了");
    expect(frame.pageCount).toBe(1);
  });

  it("keeps the answer on screen while the transcription reconnects", () => {
    const turn = {
      question: "志望理由は何でしょうか。",
      talkingPoints: ["結論", "経緯", "入社後"],
      answer: "私が志望する理由は、長期で顧客に関われるからです。",
      loading: false,
      error: null,
    };
    const listening = buildHudFrame({ ...baseState, questionCount: 1, turn });
    const reconnecting = buildHudFrame({
      ...baseState,
      questionCount: 1,
      turn,
      linkLost: true,
    });
    expect(listening.status).toContain("● 聞き取り中");
    expect(reconnecting.status).toContain("○ つなぎ直し中");
    // 読んでいる回答案はそのまま。
    expect(reconnecting.body).toBe(listening.body);
    expect(reconnecting.body).toContain("私が志望する理由は");
  });
  it("turns the answer into a script that starts with the question", () => {
    const script = buildTurnScript(turn);
    expect(script.placeholder).toBe(false);
    expect(script.bodyStart).toBe(1);
    expect(script.lines[0].startsWith("Q 学生時代に")).toBe(true);
    for (const line of script.lines) {
      expect(textWidthPx(line)).toBeLessThanOrEqual(HUD_BODY_TEXT_WIDTH);
    }
    expect(script.lines.slice(1).join("")).toBe(formatHudEmphasis(longAnswer));
  });

  it("drops blank lines between paragraphs from the script", () => {
    const script = buildTurnScript({
      ...turn,
      answer: "結論から申し上げます。\n\n理由は二つあります。",
    });
    expect(script.lines.slice(1)).toEqual([
      "結論から申し上げます。",
      "理由は二つあります。",
    ]);
  });

  it("advances script pages with one overlapping line", () => {
    expect(scriptPageCount(1)).toBe(1);
    expect(scriptPageCount(8)).toBe(1);
    expect(scriptPageCount(9)).toBe(2);
    expect(scriptPageCount(15)).toBe(2);
    expect(scriptPageCount(16)).toBe(3);
    expect(scriptPageStartLine(0)).toBe(0);
    expect(scriptPageStartLine(1)).toBe(7);
    // 最下行（8 行目）に来たら次のページへ。続きがなければ送らない。
    expect(scriptPageForLine(6, 16)).toBe(0);
    expect(scriptPageForLine(7, 16)).toBe(1);
    expect(scriptPageForLine(14, 16)).toBe(2);
    expect(scriptPageForLine(7, 8)).toBe(0);
    expect(scriptPageForLine(99, 16)).toBe(2);

    const pages = buildScriptPages(buildTurnScript(turn));
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      expect(page.length).toBeLessThanOrEqual(HUD_BODY_LINES);
    }
    // 前のページの最下行が、次のページの最上行になる。
    expect(pages[1][0]).toBe(pages[0][HUD_BODY_LINES - 1]);
    expect(pages[1][1].length).toBeGreaterThan(0);
  });

  it("shows progress while the draft is being generated", () => {
    const pending = { ...turn, talkingPoints: [], answer: "", loading: true };
    expect(buildTurnScript(pending).placeholder).toBe(true);
    const frame = buildHudFrame({
      ...baseState,
      questionCount: 1,
      turn: pending,
    });
    expect(frame.body.startsWith("Q 学生時代に")).toBe(true);
    expect(frame.body.endsWith("回答案を作成中…")).toBe(true);
    expect(frame.pageCount).toBe(1);
    expect(frame.footer).toBe("全文   タップ:停止   2回:終了");
  });

  it("shows the script page for the given page index", () => {
    const state = {
      ...baseState,
      questionCount: 2,
      answerSeconds: 42,
      turn,
    };
    const first = buildHudFrame(state);
    expect(first.status).toBe("● 聞き取り中   Q2   1:15   回答 0:42");
    expect(first.footer).toBe(
      `全文 1/${first.pageCount}   タップ:停止   2回:終了`,
    );
    expect(first.body.split("\n")).toHaveLength(HUD_BODY_LINES);
    const second = buildHudFrame({ ...state, pageIndex: 1 });
    expect(second.footer.startsWith(`全文 2/${first.pageCount}`)).toBe(true);
    expect(second.body.split("\n")[0]).toBe(first.body.split("\n").at(-1));
    const beyond = buildHudFrame({ ...state, pageIndex: 99 });
    expect(beyond.pageIndex).toBe(first.pageCount - 1);
  });

  it("shows only the talking points in the points view", () => {
    const page = buildSummaryPage(turn);
    expect(page.length).toBeLessThanOrEqual(HUD_BODY_LINES);
    expect(page[0].startsWith("Q 学生時代に")).toBe(true);
    expect(page.some((line) => line.startsWith("①結論"))).toBe(true);
    expect(page.some((line) => line.startsWith("③入社後"))).toBe(true);

    const frame = buildHudFrame({
      ...baseState,
      questionCount: 1,
      turn,
      view: "points",
    });
    expect(frame.pageCount).toBe(1);
    expect(frame.body).toBe(page.join("\n"));
    expect(frame.footer).toBe("要点   タップ:停止   2回:終了");
  });

  it("caps the points page at eight lines even with long inputs", () => {
    const page = buildSummaryPage({
      ...turn,
      question: "あ".repeat(200),
      talkingPoints: ["い".repeat(200), "う".repeat(200), "え".repeat(200)],
    });
    expect(page).toHaveLength(HUD_BODY_LINES);
    expect(page[1].endsWith("…")).toBe(true);
  });

  it("keeps every bar inside one line", () => {
    const frame = buildHudFrame({
      ...baseState,
      phase: "paused",
      questionCount: 12,
      sessionSeconds: 3599,
      turn,
    });
    expect(frame.status).toBe("■ 一時停止   Q12   59:59");
    expect(frame.footer.includes("タップ:再開")).toBe(true);
    expect(textWidthPx(frame.status)).toBeLessThanOrEqual(572);
    expect(textWidthPx(frame.footer)).toBeLessThanOrEqual(572);
  });

  it("shows idle, connecting and error states without the turn", () => {
    expect(buildHudFrame({ ...baseState, phase: "idle", turn }).body).toBe(
      "スマホの画面で「開始」を押してください。",
    );
    expect(buildHudFrame({ ...baseState, phase: "connecting" }).status).toBe(
      "○ 接続中",
    );
    const error = buildHudFrame({
      ...baseState,
      phase: "error",
      message: "Realtime セッションを作成できませんでした",
      turn,
    });
    expect(error.body.startsWith("▲ Realtime")).toBe(true);
    expect(error.footer).toBe("2回:終了");
  });

  it("shows the company memo while waiting for a question", () => {
    const frame = buildHudFrame({ ...baseState, memo });
    const lines = frame.body.split("\n");
    expect(lines[0]).toBe("■ 横浜銀行（データサイエンスコース）");
    expect(lines[1].startsWith("・地域の中小企業の")).toBe(true);
    expect(frame.body.includes("»")).toBe(false);
    expect(lines.length).toBeLessThanOrEqual(HUD_BODY_LINES);
    for (const line of lines) {
      expect(textWidthPx(line)).toBeLessThanOrEqual(HUD_BODY_TEXT_WIDTH);
    }
    expect(frame.footer).toBe("会社   タップ:停止   2回:終了");
  });

  it("splits a long memo into pages", () => {
    const longMemo = {
      title: memo.title,
      points: Array.from(
        { length: 6 },
        (_, index) => `${index + 1}${"い".repeat(50)}`,
      ),
    };
    expect(buildMemoPages(longMemo).length).toBeGreaterThan(1);
    const frame = buildHudFrame({ ...baseState, memo: longMemo, pageIndex: 1 });
    expect(frame.pageCount).toBeGreaterThan(1);
    expect(frame.body.split("\n").length).toBeLessThanOrEqual(HUD_BODY_LINES);
    expect(frame.footer.startsWith("会社 2/")).toBe(true);
  });

  it("puts the company memo after the answer pages", () => {
    const state = { ...baseState, questionCount: 1, turn, memo };
    const withoutMemo = buildHudFrame({ ...state, memo: null });
    const first = buildHudFrame(state);
    expect(first.pageCount).toBe(withoutMemo.pageCount + 1);
    expect(first.footer.startsWith("全文 1/")).toBe(true);
    const last = buildHudFrame({ ...state, pageIndex: first.pageCount - 1 });
    expect(last.body.startsWith("■ 横浜銀行")).toBe(true);
    expect(last.footer.startsWith("会社")).toBe(true);
  });

  it("wraps page navigation around both ends", () => {
    expect(stepHudPageIndex(0, -1, 4)).toBe(3);
    expect(stepHudPageIndex(3, 1, 4)).toBe(0);
    expect(stepHudPageIndex(1, 1, 4)).toBe(2);
    expect(stepHudPageIndex(0, 1, 1)).toBe(0);
    expect(stepHudPageIndex(9, 1, 4)).toBe(0);
    expect(stepHudPageIndex(0, 1, 0)).toBe(0);
  });
});
