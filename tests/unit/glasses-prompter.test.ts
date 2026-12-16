import { describe, expect, it } from "vitest";

import {
  buildTurnScript,
  HUD_BODY_LINES,
  scriptPageForLine,
  scriptPageStartLine,
  type HudTurn,
} from "@/lib/glasses/hud-view";
import {
  advancePrompter,
  buildPrompterScript,
  confirmPrompter,
  createPrompterState,
  jumpPrompter,
  lineAtPosition,
  lineStartPosition,
  matchSpokenPosition,
  normalizeForMatch,
  prompterFinished,
  prompterReadingLine,
  prompterSearchAhead,
  prompterTuning,
  type PrompterMode,
} from "@/lib/glasses/prompter";

const answer =
  "私が学生時代に最も力を入れたのは、野生動物の出没を検知するシステムの社会実装です。山形県鶴岡市の自治体所有地で、現地の方へのヒアリングから始め、設置の許可調整、端末内で完結する推論の実装、画像の整理と運用の改善までを一貫して担当しました。特に意識したのは、精度の高い仕組みを作って終わりにせず、現場の方が判断に使える状態まで持っていくことです。最初の半年は誤検知が多く、現地の方から使いにくいという声をいただきましたが、原因を一つずつ切り分け、設置場所と判定のしきい値を見直すことで、通知の数を三分の一に減らしました。この経験で培った、課題を聞き取り形にする力を、御社でも活かしたいと考えています。";

const turn: HudTurn = {
  question: "学生時代に最も力を入れたことを教えてください。",
  talkingPoints: [],
  answer,
  loading: false,
  error: null,
};

describe("prompter matching", () => {
  it("normalizes script and speech to the same form", () => {
    expect(normalizeForMatch("ＡＩ・データ、分析です。")).toBe(
      "aiでーた分析です",
    );
    expect(normalizeForMatch(" 3 年間 ")).toBe("3年間");
  });

  it("maps positions to lines", () => {
    const script = buildPrompterScript(["あいう、", "えお。", "かきくけ"]);
    expect(script.chars.join("")).toBe("あいうえおかきくけ");
    expect(script.lineEnds).toEqual([3, 5, 9]);
    expect(lineAtPosition(script, 0)).toBe(0);
    expect(lineAtPosition(script, 3)).toBe(1);
    expect(lineAtPosition(script, 8)).toBe(2);
    expect(lineAtPosition(script, 99)).toBe(2);
    expect(lineStartPosition(script, 0)).toBe(0);
    expect(lineStartPosition(script, 2)).toBe(5);
  });

  it("finds how far the speaker has read", () => {
    const script = buildPrompterScript([answer]);
    const spoken = "私が学生時代に最も力を入れたのは";
    expect(matchSpokenPosition(script, spoken, 0)).toBe(
      normalizeForMatch(spoken).length,
    );
    // 認識の表記が原稿と少し違っても、同じ位置に合う。
    expect(
      matchSpokenPosition(script, "わたしが学生時代に、最も力を入れたのは", 0),
    ).toBe(normalizeForMatch(spoken).length);
    expect(
      matchSpokenPosition(script, "えー、野生動物の出没を検知するシステム", 10),
    ).toBe(
      normalizeForMatch(
        "私が学生時代に最も力を入れたのは、野生動物の出没を検知するシステム",
      ).length,
    );
  });

  it("ignores speech that is not in the script", () => {
    const script = buildPrompterScript([answer]);
    expect(
      matchSpokenPosition(
        script,
        "本日はお時間をいただきありがとうございます",
        0,
      ),
    ).toBeNull();
    expect(matchSpokenPosition(script, "です", 0)).toBeNull();
    expect(matchSpokenPosition(script, "", 0)).toBeNull();
    expect(
      matchSpokenPosition(buildPrompterScript([]), "学生時代", 0),
    ).toBeNull();
  });

  it("does not jump far ahead unless asked to search the whole script", () => {
    const script = buildPrompterScript([answer]);
    const ending = "御社でも活かしたいと考えています";
    expect(matchSpokenPosition(script, ending, 0)).toBeNull();
    expect(
      matchSpokenPosition(script, ending, 0, Number.POSITIVE_INFINITY),
    ).toBe(script.chars.length);
  });
});

describe("prompter tracking", () => {
  it("moves ahead with speaking time, up to one line past the confirmed spot", () => {
    let state = createPrompterState(0);
    state = advancePrompter(state, 2);
    expect(state.position).toBe(prompterTuning.rate * 2);
    state = advancePrompter(state, 60);
    expect(state.position).toBe(prompterTuning.maxLeadChars);
    // 話していない間は進まず、戻りもしない。
    expect(advancePrompter(state, 60)).toBe(state);
    expect(advancePrompter(state, 1).position).toBe(state.position);
  });

  it("re-anchors on recognized text and adapts the reading speed", () => {
    let state = createPrompterState(0);
    state = confirmPrompter(state, 30, 6);
    expect(state.confirmed).toBe(30);
    expect(state.position).toBeGreaterThanOrEqual(30);
    // 4 秒で 40 文字進んだ → 速いほうへ寄せる。
    const faster = confirmPrompter(state, 70, 10);
    expect(faster.rate).toBeGreaterThan(state.rate);
    expect(faster.rate).toBeLessThanOrEqual(prompterTuning.maxRate);
    // 手前の位置を渡されても戻らない。
    expect(confirmPrompter(faster, 10, 11)).toBe(faster);
  });

  it("waits for recognition before treating the next line as reached", () => {
    const script = buildPrompterScript([
      "あ".repeat(28),
      "い".repeat(28),
      "う".repeat(28),
    ]);
    const state = { ...createPrompterState(0), confirmed: 5, position: 80 };
    // 推定だけが 3 行目まで進んでいても、確かめてあるのは 1 行目なので 2 行目まで。
    expect(prompterReadingLine(script, state)).toBe(1);
    expect(
      prompterReadingLine(script, { ...state, confirmed: 30, position: 80 }),
    ).toBe(2);
    expect(prompterFinished(script, state)).toBe(false);
    expect(prompterFinished(script, { ...state, confirmed: 75 })).toBe(true);
    expect(prompterFinished(script, createPrompterState(0))).toBe(false);
  });

  it("restarts from the spot chosen by hand", () => {
    const state = jumpPrompter(
      confirmPrompter(createPrompterState(0), 90, 20),
      28,
      25,
    );
    expect(state.confirmed).toBe(28);
    expect(state.position).toBe(28);
    expect(advancePrompter(state, 26).position).toBe(28 + prompterTuning.rate);
  });
});

describe("prompter tracking by the wearer's voice", () => {
  const script = buildPrompterScript(
    Array.from({ length: 10 }, (_, line) =>
      String.fromCodePoint(0x3042 + line).repeat(28),
    ),
  );

  it("keeps moving with speaking time even when no recognized text matches", () => {
    let state = createPrompterState(0);
    state = advancePrompter(state, 20, "voice");
    // 1 行ぶんで止まらず、話した時間のぶんだけ進む。
    expect(state.position).toBe(prompterTuning.rate * 20);
    expect(prompterReadingLine(script, state, "voice")).toBe(4);
    // 同じ状態でも、声を見分けられないときは確かめた行の次までにとどめる。
    expect(prompterReadingLine(script, state)).toBe(1);
    // 話していないあいだは進まない。
    expect(advancePrompter(state, 20, "voice")).toBe(state);
    expect(prompterFinished(script, state, "voice")).toBe(false);
    state = advancePrompter(state, 60, "voice");
    expect(prompterFinished(script, state, "voice")).toBe(true);
    // 認識では何も確かめていないので、confirmed では読み終えたとしない。
    expect(prompterFinished(script, state)).toBe(false);
  });

  it("waits, without going back, when recognition shows the estimate ran ahead", () => {
    let state = advancePrompter(createPrompterState(0), 20, "voice");
    expect(state.position).toBe(120);
    // 20 秒話した時点で届いた文字は、84 文字目までだった（実際は遅めに読んでいる）。
    state = confirmPrompter(state, 84, 20, "voice");
    expect(state.confirmed).toBe(84);
    expect(state.position).toBe(120);
    // 実際の位置が追いつくまでは進めない。
    expect(advancePrompter(state, 22, "voice").position).toBe(120);
    expect(advancePrompter(state, 40, "voice").position).toBeGreaterThan(120);
    // 探す範囲は、先に行った推定位置の先までを含む。
    expect(prompterSearchAhead(state)).toBe(
      120 - 84 + prompterTuning.lookAhead,
    );
  });

  it("jumps ahead when recognition is ahead of the estimate", () => {
    let state = advancePrompter(createPrompterState(0), 5, "voice");
    state = confirmPrompter(state, 90, 5, "voice");
    expect(state.position).toBeGreaterThanOrEqual(90);
    expect(prompterReadingLine(script, state, "voice")).toBe(3);
  });
});

/**
 * 原稿を一定の速さで読み上げたときの、ページ送りの通し確認。
 * 認識した文字は 1.8 秒ごとの区切りで、さらに 0.8 秒遅れて届くものとする。
 */
function simulateReading(
  charsPerSecond: number,
  garble: boolean,
  mode: PrompterMode = "confirmed",
  hears = true,
) {
  const script = buildTurnScript(turn);
  const prompter = buildPrompterScript(script.lines.slice(script.bodyStart));
  const total = prompter.chars.length;
  const heardChars = prompter.chars.map((char, index) =>
    garble && index % 9 === 4 ? "ん" : char,
  );
  const speakingSeconds = total / charsPerSecond;
  let state = createPrompterState(0);
  let page = 0;
  let earliestFlipMargin = Number.POSITIVE_INFINITY;
  let latestFlipOverrun = 0;
  let finishedAt: number | null = null;

  for (let time = 0; time <= speakingSeconds + 8; time += 0.25) {
    const speech = Math.min(time, speakingSeconds);
    const chunks = Math.floor(Math.max(0, time - 0.8) / 1.8);
    const heard = Math.min(total, Math.floor(chunks * 1.8 * charsPerSecond));
    const matched = hears
      ? matchSpokenPosition(
          prompter,
          heardChars.slice(0, heard).join(""),
          state.confirmed,
          mode === "voice" ? prompterSearchAhead(state) : undefined,
        )
      : null;
    if (matched !== null) {
      state = confirmPrompter(state, matched, speech, mode);
    }
    state = advancePrompter(state, speech, mode);

    const actual = Math.min(total - 1, Math.floor(speech * charsPerSecond));
    const nextPage = scriptPageForLine(
      script.bodyStart + prompterReadingLine(prompter, state, mode),
      script.lines.length,
    );
    if (nextPage !== page) {
      // 送った時点で、実際に読んでいる位置が新しいページの最上行（＝前のページの最下行）
      // の先頭からどれだけ進んでいるか。負なら、まだ読んでいない行を消したことになる。
      const topLine = scriptPageStartLine(nextPage) - script.bodyStart;
      const topStart = lineStartPosition(prompter, topLine);
      earliestFlipMargin = Math.min(earliestFlipMargin, actual - topStart);
      latestFlipOverrun = Math.max(
        latestFlipOverrun,
        actual - lineStartPosition(prompter, topLine + 1),
      );
      page = nextPage;
    }
    if (finishedAt === null && prompterFinished(prompter, state, mode)) {
      finishedAt = time;
    }
  }
  return {
    pages: page + 1,
    lineCount: script.lines.length,
    earliestFlipMargin,
    latestFlipOverrun,
    finishedAfterSpeech:
      finishedAt === null ? null : finishedAt - speakingSeconds,
  };
}

describe("prompter end to end", () => {
  it.each([
    [3.5, false],
    [5, false],
    [7, false],
    [5, true],
    [4, true],
  ])(
    "follows a reader at %s chars/s (garbled: %s) without hiding unread lines",
    (charsPerSecond, garble) => {
      const result = simulateReading(charsPerSecond, garble);
      expect(result.lineCount).toBeGreaterThan(HUD_BODY_LINES);
      expect(result.pages).toBeGreaterThan(1);
      // 送るのは、最下行に入る 1 秒前より早くならない。
      expect(result.earliestFlipMargin).toBeGreaterThanOrEqual(-charsPerSecond);
      // 遅くとも、最下行を読み終えてから 1 秒以内には送る。
      expect(result.latestFlipOverrun).toBeLessThanOrEqual(charsPerSecond);
      // 読み終えたことに、読み終わりの前後数秒で気づく。
      expect(result.finishedAfterSpeech).not.toBeNull();
      expect(result.finishedAfterSpeech ?? 99).toBeLessThanOrEqual(4);
    },
  );
});

describe("prompter end to end, following the wearer's voice", () => {
  it.each([
    [5, false],
    [6, false],
    [7.5, false],
    [6, true],
    [5, true],
  ])(
    "follows a reader at %s chars/s (garbled: %s) with recognized text",
    (charsPerSecond, garble) => {
      const result = simulateReading(charsPerSecond, garble, "voice");
      expect(result.pages).toBeGreaterThan(1);
      // 送るのは、最下行に入る 1.5 秒前より早くならない。
      expect(result.earliestFlipMargin).toBeGreaterThanOrEqual(
        -charsPerSecond * 1.5,
      );
      // 遅くとも、最下行を読み終えてから 1 秒以内には送る。
      expect(result.latestFlipOverrun).toBeLessThanOrEqual(charsPerSecond);
      expect(result.finishedAfterSpeech ?? 99).toBeLessThanOrEqual(4);
    },
  );

  it.each([5, 6, 7])(
    "still pages to the end at %s chars/s when nothing is recognized",
    (charsPerSecond) => {
      // 実機では、文字起こしが原稿と合わず、1 行ぶん進んだところで止まっていた。
      const stuck = simulateReading(charsPerSecond, false, "confirmed", false);
      expect(stuck.pages).toBe(1);

      const result = simulateReading(charsPerSecond, false, "voice", false);
      expect(result.pages).toBeGreaterThan(1);
      // 話した時間だけが頼りなので、読む速さの見込み違いのぶんはずれる（2 行以内）。
      expect(result.earliestFlipMargin).toBeGreaterThanOrEqual(-56);
      expect(result.latestFlipOverrun).toBeLessThanOrEqual(56);
    },
  );
});
