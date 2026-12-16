/**
 * グラスに出す 3 つのテキスト領域（上: 状態 / 中: 本文 / 下: 操作）の内容を、
 * 面接セッションの状態から組み立てる純関数。
 */
import {
  clampHudLines,
  cleanHudText,
  formatHudClock,
  formatHudEmphasis,
  HUD_HEIGHT,
  HUD_LINE_HEIGHT,
  HUD_WIDTH,
  paginateHudLines,
  truncateHudLine,
  wrapHudText,
} from "@/lib/glasses/hud-text";

export const hudRegions = {
  status: {
    containerID: 1,
    containerName: "yfy-status",
    xPosition: 0,
    yPosition: 0,
    width: HUD_WIDTH,
    height: 31,
    paddingLength: 2,
    textColor: 2,
  },
  body: {
    containerID: 2,
    containerName: "yfy-body",
    xPosition: 0,
    yPosition: 32,
    width: HUD_WIDTH,
    height: 224,
    paddingLength: 4,
    textColor: 4,
  },
  footer: {
    containerID: 3,
    containerName: "yfy-footer",
    xPosition: 0,
    yPosition: 257,
    width: HUD_WIDTH,
    height: HUD_HEIGHT - 257,
    paddingLength: 2,
    textColor: 2,
  },
} as const;

/** 本文 1 行の幅。全角 28 文字ぶん（余白と誤差ぶんを引いた値）。 */
export const HUD_BODY_TEXT_WIDTH = 560;
export const HUD_BODY_LINES = Math.floor(
  (hudRegions.body.height - hudRegions.body.paddingLength * 2) /
    HUD_LINE_HEIGHT,
);
const HUD_BAR_TEXT_WIDTH = 564;
const questionMaxLines = 2;
const talkingPointMaxLines = 2;
const pointMarks = ["①", "②", "③"];
// 半角空白は 5px しかないので、項目の区切りには 3 つ並べる。
const barGap = "   ";

export type HudPhase = "idle" | "connecting" | "listening" | "paused" | "error";

export type HudTurn = {
  question: string;
  talkingPoints: string[];
  answer: string;
  loading: boolean;
  error: string | null;
};

/** 面接前学習から作る、会社ごとのカンペ。 */
export type HudMemo = {
  title: string;
  points: string[];
};

/**
 * 回答案の出し方。
 * script は全文を原稿として出し、読んだ分だけ自動で先へ送る。points は要点だけを 1 画面で出す。
 */
export type HudView = "script" | "points";

/** 原稿として出す行。先頭が質問で、bodyStart 行目からが読み上げる本文。 */
export type HudScript = {
  lines: string[];
  bodyStart: number;
  /** 回答案がまだなく、案内の行だけを出している。 */
  placeholder: boolean;
};

type HudPageKind = "summary" | "answer" | "memo" | "wait";
type HudPage = { kind: HudPageKind; lines: string[] };

const pageLabels: Record<HudPageKind, string> = {
  summary: "要点",
  answer: "全文",
  memo: "会社",
  wait: "",
};

export type HudState = {
  phase: HudPhase;
  /** セッション開始からの秒数。 */
  sessionSeconds: number;
  /** 直近の質問のあと、自分が話していた秒数。 */
  answerSeconds: number;
  questionCount: number;
  turn: HudTurn | null;
  view: HudView;
  /** 選んでいる会社のカンペ。面接前学習がまだなら null。 */
  memo: HudMemo | null;
  pageIndex: number;
  message: string | null;
  /**
   * 聞き取りの途中で文字起こしの接続が切れ、つなぎ直しているあいだ true。
   * 読んでいる回答案は消さず、状態の表示だけを変える。
   */
  linkLost?: boolean;
};

export type HudFrame = {
  status: string;
  body: string;
  footer: string;
  pageIndex: number;
  pageCount: number;
};

/** 回答案がまだないときに、質問の下へ出す案内。 */
function buildPendingLines(turn: HudTurn): string[] {
  return turn.error
    ? wrapHudText(`▲ ${turn.error}`, HUD_BODY_TEXT_WIDTH)
    : [turn.loading ? "回答案を作成中…" : "回答案はありません。"];
}

/** 要点だけの 1 画面。質問（2 行まで）と、要点 3 つ（各 2 行まで）。 */
export function buildSummaryPage(turn: HudTurn): string[] {
  const lines = clampHudLines(
    wrapHudText(cleanHudText(`Q ${turn.question}`), HUD_BODY_TEXT_WIDTH),
    questionMaxLines,
    HUD_BODY_TEXT_WIDTH,
  );
  const points = turn.talkingPoints
    .map((point) => cleanHudText(point).trim())
    .filter(Boolean);
  if (points.length === 0) {
    lines.push(...buildPendingLines(turn));
    return clampHudLines(lines, HUD_BODY_LINES, HUD_BODY_TEXT_WIDTH);
  }
  points.slice(0, pointMarks.length).forEach((point, index) => {
    lines.push(
      ...clampHudLines(
        wrapHudText(`${pointMarks[index]}${point}`, HUD_BODY_TEXT_WIDTH),
        talkingPointMaxLines,
        HUD_BODY_TEXT_WIDTH,
      ),
    );
  });
  return lines;
}

/**
 * 回答案の全文を、読み上げ用の原稿にする。1 行目が質問、2 行目からが本文。
 * 段落の間の空行は、行数を使うので詰める。
 */
export function buildTurnScript(turn: HudTurn): HudScript {
  const lines = [
    truncateHudLine(cleanHudText(`Q ${turn.question}`), HUD_BODY_TEXT_WIDTH),
  ];
  const answer = cleanHudText(formatHudEmphasis(turn.answer)).trim();
  if (!answer) {
    lines.push(...buildPendingLines(turn));
    return { lines, bodyStart: 1, placeholder: true };
  }
  lines.push(
    ...wrapHudText(answer, HUD_BODY_TEXT_WIDTH).filter((line) => line.trim()),
  );
  if (turn.error) {
    lines.push(...wrapHudText(`▲ ${turn.error}`, HUD_BODY_TEXT_WIDTH));
  }
  return { lines, bodyStart: 1, placeholder: false };
}

// 原稿のページは 1 行重ねて送る。前のページの最下行が次のページの最上行になり、
// 続きは上から 2 行目に現れる。
const scriptPageStep = HUD_BODY_LINES - 1;

export function scriptPageCount(lineCount: number): number {
  return lineCount <= HUD_BODY_LINES
    ? 1
    : Math.ceil((lineCount - 1) / scriptPageStep);
}

/** line 行目（0 始まり）を読んでいるときに出すページ。最下行に来たら次のページへ進む。 */
export function scriptPageForLine(line: number, lineCount: number): number {
  return clampHudPageIndex(
    Math.floor(line / scriptPageStep),
    scriptPageCount(lineCount),
  );
}

/** pageIndex ページ目の最上行が、原稿の何行目か。 */
export function scriptPageStartLine(pageIndex: number): number {
  return Math.max(0, pageIndex) * scriptPageStep;
}

export function buildScriptPages(script: HudScript): string[][] {
  return Array.from(
    { length: scriptPageCount(script.lines.length) },
    (_, pageIndex) => {
      const start = scriptPageStartLine(pageIndex);
      return script.lines.slice(start, start + HUD_BODY_LINES);
    },
  );
}

/** 会社のカンペ。1 行目が会社名、以降が要点（1 項目 2 行まで）。 */
export function buildMemoPages(memo: HudMemo): string[][] {
  const lines = [
    truncateHudLine(cleanHudText(`■ ${memo.title}`), HUD_BODY_TEXT_WIDTH),
  ];
  memo.points
    .map((point) => cleanHudText(point).trim())
    .filter(Boolean)
    .forEach((point) => {
      lines.push(
        ...clampHudLines(
          wrapHudText(`・${point}`, HUD_BODY_TEXT_WIDTH),
          talkingPointMaxLines,
          HUD_BODY_TEXT_WIDTH,
        ),
      );
    });
  return paginateHudLines(lines, HUD_BODY_LINES);
}

function buildWaitingBody(state: HudState): string[] {
  if (state.phase === "idle") {
    return ["スマホの画面で「開始」を押してください。"];
  }
  if (state.phase === "connecting") {
    return ["音声認識に接続しています…"];
  }
  if (state.phase === "error") {
    return wrapHudText(
      `▲ ${state.message ?? "エラーが起きました。"}`,
      HUD_BODY_TEXT_WIDTH,
    );
  }
  if (state.phase === "paused") {
    return ["一時停止中です。タップで再開します。"];
  }
  // 聞き取った文字はグラスに出さない。途中の認識は崩れた文になりやすく、読む邪魔になる。
  return ["質問を待っています…"];
}

function buildStatus(state: HudState): string {
  const clock = formatHudClock(state.sessionSeconds);
  const question =
    state.questionCount > 0 ? `${barGap}Q${state.questionCount}` : "";
  const answer =
    state.turn && state.answerSeconds > 0
      ? `${barGap}回答 ${formatHudClock(state.answerSeconds)}`
      : "";
  const text =
    state.phase === "idle"
      ? `■ Yell for You${barGap}待機中`
      : state.phase === "connecting"
        ? "○ 接続中"
        : state.phase === "paused"
          ? `■ 一時停止${question}${barGap}${clock}`
          : state.phase === "error"
            ? "▲ エラー"
            : state.linkLost
              ? `○ つなぎ直し中${question}${barGap}${clock}${answer}`
              : `● 聞き取り中${question}${barGap}${clock}${answer}`;
  return truncateHudLine(text, HUD_BAR_TEXT_WIDTH);
}

function buildFooter(
  state: HudState,
  pages: HudPage[],
  pageIndex: number,
): string {
  const parts: string[] = [];
  const kind = pages[pageIndex].kind;
  const label = pageLabels[kind];
  if (label) {
    // 番号は同じ種類のページの中で数える（全文 2/3、会社 1/2 のように）。
    const first = pages.findIndex((page) => page.kind === kind);
    const count = pages.filter((page) => page.kind === kind).length;
    parts.push(
      count > 1 ? `${label} ${pageIndex - first + 1}/${count}` : label,
    );
  }
  if (state.phase === "listening") {
    parts.push("タップ:停止");
  } else if (state.phase === "paused") {
    parts.push("タップ:再開");
  }
  parts.push("2回:終了");
  return truncateHudLine(parts.join(barGap), HUD_BAR_TEXT_WIDTH);
}

export function clampHudPageIndex(
  pageIndex: number,
  pageCount: number,
): number {
  return Math.min(Math.max(0, pageIndex), Math.max(0, pageCount - 1));
}

/** 端まで行ったら反対の端へ回る。回答案の先頭から 1 つ戻ると会社のカンペに出る。 */
export function stepHudPageIndex(
  pageIndex: number,
  delta: number,
  pageCount: number,
): number {
  if (pageCount <= 0) {
    return 0;
  }
  const current = clampHudPageIndex(pageIndex, pageCount);
  return (((current + delta) % pageCount) + pageCount) % pageCount;
}

function buildPages(state: HudState): HudPage[] {
  const live = state.phase === "listening" || state.phase === "paused";
  const memoPages = state.memo
    ? buildMemoPages(state.memo).map(
        (lines): HudPage => ({ kind: "memo", lines }),
      )
    : [];
  if (live && state.turn) {
    const turnPages =
      state.view === "points"
        ? [{ kind: "summary" as const, lines: buildSummaryPage(state.turn) }]
        : buildScriptPages(buildTurnScript(state.turn)).map(
            (lines): HudPage => ({ kind: "answer", lines }),
          );
    return [...turnPages, ...memoPages];
  }
  if (state.phase === "listening" && memoPages.length > 0) {
    // 質問を待つ間は会社のカンペを出す。
    return memoPages;
  }
  return [{ kind: "wait", lines: buildWaitingBody(state) }];
}

export function buildHudFrame(state: HudState): HudFrame {
  const pages = buildPages(state);
  const pageIndex = clampHudPageIndex(state.pageIndex, pages.length);
  return {
    status: buildStatus(state),
    body: pages[pageIndex].lines.join("\n"),
    footer: buildFooter(state, pages, pageIndex),
    pageIndex,
    pageCount: pages.length,
  };
}
