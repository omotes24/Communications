/**
 * Even G2 の HUD（576x288・緑単色・固定フォント）向けの文字幅計算と折り返し。
 *
 * グラスのファームウェアは 1 種類の LVGL フォントしか持たず、行の高さは 27px 固定。
 * 全角文字は 20px、ASCII は下表の幅（@evenrealities/pretext 0.1.4 の実測値）。
 * ここで自前で改行を入れておくと、ファームウェア側の折り返しに頼らずに
 * 「1 画面に何行入るか」を確定できる。
 */

export const HUD_WIDTH = 576;
export const HUD_HEIGHT = 288;
export const HUD_LINE_HEIGHT = 27;
export const HUD_FULL_WIDTH_PX = 20;

// U+0020..U+007E の送り幅(px).
const asciiWidths = [
  5, 4, 6, 15, 13, 14, 16, 4, 7, 7, 8, 10, 5, 10, 5, 8, 12, 8, 12, 12, 13, 12,
  12, 13, 12, 12, 4, 5, 10, 10, 10, 12, 17, 14, 12, 12, 12, 11, 11, 12, 12, 6,
  9, 12, 10, 16, 12, 12, 12, 12, 12, 12, 12, 12, 14, 16, 14, 14, 13, 7, 8, 7,
  10, 9, 4, 12, 11, 11, 11, 11, 10, 11, 11, 4, 7, 10, 4, 16, 11, 11, 11, 11, 8,
  11, 8, 12, 12, 16, 12, 12, 10, 9, 4, 9, 16,
];

const lineStartProhibited = new Set(
  Array.from(
    "、。，．・：；？！?!)）」』】〉》〕］｝ー〜…ゝゞ々ぁぃぅぇぉっゃゅょァィゥェォッャュョ",
  ),
);
const lineEndProhibited = new Set(Array.from("(（「『【〈《〔［｛"));

export function charWidthPx(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  if (code >= 0x20 && code <= 0x7e) {
    return asciiWidths[code - 0x20];
  }
  if (code < 0x20) {
    return 0;
  }
  // 全角の記号・かな・漢字・全角英数、罫線、図形。
  if (
    code >= 0x2e80 ||
    (code >= 0x2460 && code <= 0x24ff) ||
    (code >= 0x2500 && code <= 0x25ff) ||
    (code >= 0x2600 && code <= 0x266f)
  ) {
    return HUD_FULL_WIDTH_PX;
  }
  // それ以外（ラテン拡張・ギリシャ・矢印など）は広めに見積もる。
  return 17;
}

export function textWidthPx(text: string): number {
  let width = 0;
  for (const char of text) {
    width += charWidthPx(char);
  }
  return width;
}

type Unit = { text: string; width: number; space: boolean };

function isAsciiWordChar(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return code > 0x20 && code <= 0x7e;
}

function splitIntoUnits(paragraph: string, maxWidthPx: number): Unit[] {
  const units: Unit[] = [];
  let word = "";
  const flushWord = () => {
    if (!word) {
      return;
    }
    // 1 行に収まらない長い英数字列は文字単位に割る。
    if (textWidthPx(word) > maxWidthPx) {
      for (const char of word) {
        units.push({ text: char, width: charWidthPx(char), space: false });
      }
    } else {
      units.push({ text: word, width: textWidthPx(word), space: false });
    }
    word = "";
  };
  for (const char of paragraph) {
    if (isAsciiWordChar(char)) {
      word += char;
      continue;
    }
    flushWord();
    const isSpace = char === " " || char === "　" || char === "\t";
    units.push({
      text: isSpace && char === "\t" ? " " : char,
      width: charWidthPx(isSpace && char === "\t" ? " " : char),
      space: isSpace,
    });
  }
  flushWord();
  return units;
}

function wrapParagraph(paragraph: string, maxWidthPx: number): string[] {
  const units = splitIntoUnits(paragraph, maxWidthPx);
  const lines: string[] = [];
  let current: Unit[] = [];
  let currentWidth = 0;

  const pushLine = (lineUnits: Unit[]) => {
    lines.push(
      lineUnits
        .map((unit) => unit.text)
        .join("")
        .replace(/[ 　]+$/, ""),
    );
  };

  for (const unit of units) {
    if (current.length === 0 && unit.space) {
      continue;
    }
    if (currentWidth + unit.width <= maxWidthPx) {
      current.push(unit);
      currentWidth += unit.width;
      continue;
    }
    if (unit.space) {
      pushLine(current);
      current = [];
      currentWidth = 0;
      continue;
    }

    // 禁則: 行頭に置けない文字は直前の 1 単位を道連れにして次行へ送る。
    let carry: Unit[] = [];
    if (lineStartProhibited.has(unit.text) && current.length > 1) {
      carry = [current.pop() as Unit];
    }
    // 禁則: 開き括弧で行を終えない。
    while (
      current.length > 1 &&
      lineEndProhibited.has(current[current.length - 1].text)
    ) {
      carry.unshift(current.pop() as Unit);
    }
    pushLine(current);
    current = [...carry, unit];
    currentWidth = current.reduce((sum, item) => sum + item.width, 0);
  }
  if (current.length > 0) {
    pushLine(current);
  }
  return lines.length > 0 ? lines : [""];
}

/** 明示的な改行を保ったまま、幅 maxWidthPx に収まる行へ分ける。 */
export function wrapHudText(text: string, maxWidthPx: number): string[] {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .flatMap((paragraph) => wrapParagraph(paragraph, maxWidthPx));
}

/** 1 行に収まるよう末尾を … で切る。 */
export function truncateHudLine(text: string, maxWidthPx: number): string {
  // 改行だけを空白に直す。連続した空白は区切りとして使うので残す。
  const singleLine = text.replace(/[\r\n\t]+/g, " ").trim();
  if (textWidthPx(singleLine) <= maxWidthPx) {
    return singleLine;
  }
  const ellipsis = "…";
  const budget = maxWidthPx - charWidthPx(ellipsis);
  let width = 0;
  let result = "";
  for (const char of singleLine) {
    const next = width + charWidthPx(char);
    if (next > budget) {
      break;
    }
    width = next;
    result += char;
  }
  return `${result}${ellipsis}`;
}

/** maxLines 行を超える分を捨て、最終行の末尾を … にする。 */
export function clampHudLines(
  lines: string[],
  maxLines: number,
  maxWidthPx: number,
): string[] {
  if (lines.length <= maxLines) {
    return lines;
  }
  const kept = lines.slice(0, maxLines);
  kept[maxLines - 1] = truncateHudLine(`${kept[maxLines - 1]}…`, maxWidthPx);
  return kept;
}

export function paginateHudLines(
  lines: string[],
  linesPerPage: number,
): string[][] {
  const pages: string[][] = [];
  for (let index = 0; index < lines.length; index += linesPerPage) {
    pages.push(lines.slice(index, index + linesPerPage));
  }
  return pages.length > 0 ? pages : [[]];
}

/**
 * グラスに出せない文字を直す。半角カタカナはフォントにないので全角にし、
 * 制御文字・ゼロ幅文字・文字化けの印（U+FFFD）を落とす。
 * 生成の途中で届いた文の末尾に残る、切れたエスケープ（バックスラッシュの後ろが欠けたもの）も落とす。
 */
export function cleanHudText(text: string): string {
  return text
    .replace(/[\uFF61-\uFF9F]+/g, (run) => run.normalize("NFKC"))
    .replace(/[\p{Cf}\uFE00-\uFE0F\uFFFD]|(?![\n\t])\p{Cc}/gu, "")
    .replace(/\\(?:u[0-9a-fA-F]{0,3})?$/, "");
}

/**
 * 回答本文の **強調** は太字にできないので【】で囲む。
 * 生成の途中で届いた文の、まだ閉じていない印や、末尾に半分だけ届いた印は落とす。
 */
export function formatHudEmphasis(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, "【$1】")
    .replace(/\*\*/g, "")
    .replace(/\*$/, "");
}

export function formatHudClock(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}
