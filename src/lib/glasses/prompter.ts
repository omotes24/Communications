/**
 * 読み上げ位置の追跡。
 * グラスに出している原稿（回答案の行）のどこを読んでいるかを推定する。表示を持たない
 * 純関数だけを置く。
 *
 * 進め方は 2 通りある。
 * - voice: グラスをかけている人の声を見分けられるとき。話した時間のぶんだけ進め、認識した
 *   文字が原稿と合えば位置を合わせ直す。文字が合わなくても止まらない。
 * - confirmed: 声を見分けられないとき（スマホのマイク、グラスなし）。だれの声か分からない
 *   ので、認識した文字が原稿と合ったところから 1 行ぶんまでしか進めない。
 */

export type PrompterMode = "voice" | "confirmed";

export const prompterTuning = {
  /** 照合に使う、発話の末尾の文字数。 */
  tailLength: 20,
  /** 確かめた位置より手前をどこまで見直すか。 */
  lookBehind: 6,
  /** 確かめた位置より先をどこまで探すか（3 行ぶん）。 */
  lookAhead: 84,
  /** これ以上のスコアで一致とみなす。7 文字続けて合うと 14。 */
  minScore: 14,
  /**
   * 読む速さの初期値と範囲（文字/秒。記号と空白を除いた文字で数える）。
   * 実機で、約 185 文字の回答案を 27 秒ほど話して読み終えていた（1 秒あたり 7 文字弱）。
   * 送るのが早すぎると読んでいない行が消えるので、初期値は少し遅めにしてある。
   */
  rate: 6,
  minRate: 3.5,
  maxRate: 10,
  /** 話してから文字として届くまでの遅れ（秒）。 */
  heardDelaySeconds: 1.5,
  /** confirmed のとき、確かめた位置より先へ時間だけで進めてよい文字数（1 行ぶん）。 */
  maxLeadChars: 28,
  /** 行に入ってから、この文字数を読んだところでその行にいるとみなす。 */
  lineEntryChars: 6,
  /** 原稿の終わりからこの文字数以内まで確かめたら、読み終えたとみなす。 */
  finishChars: 12,
} as const;

const katakanaStart = 0x30a1;
const katakanaEnd = 0x30f6;
const katakanaToHiragana = 0x60;
const matchable = /[\p{L}\p{N}]/u;

/** 照合用に、表記の揺れ（全角半角、カタカナ、大文字）と記号・空白を落とす。 */
export function normalizeForMatch(text: string): string {
  let result = "";
  for (const char of text.normalize("NFKC").toLowerCase()) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= katakanaStart && code <= katakanaEnd) {
      result += String.fromCodePoint(code - katakanaToHiragana);
    } else if (matchable.test(char)) {
      result += char;
    }
  }
  return result;
}

export type PrompterScript = {
  /** 照合用に正規化した原稿（1 文字ずつ）。 */
  chars: string[];
  /** 各行の終わりが、原稿の先頭から数えて何文字目か。 */
  lineEnds: number[];
};

export function buildPrompterScript(lines: string[]): PrompterScript {
  const chars: string[] = [];
  const lineEnds: number[] = [];
  for (const line of lines) {
    chars.push(...Array.from(normalizeForMatch(line)));
    lineEnds.push(chars.length);
  }
  return { chars, lineEnds };
}

/** position 文字目まで読んだとき、いま読んでいる行（0 始まり）。 */
export function lineAtPosition(
  script: PrompterScript,
  position: number,
): number {
  const index = script.lineEnds.findIndex((end) => position < end);
  return index < 0 ? Math.max(0, script.lineEnds.length - 1) : index;
}

/** line 行目の先頭が、原稿の先頭から数えて何文字目か。 */
export function lineStartPosition(
  script: PrompterScript,
  line: number,
): number {
  return line <= 0 ? 0 : (script.lineEnds[line - 1] ?? script.chars.length);
}

/**
 * 認識した発話の末尾が、原稿のどこまで進んだところに当たるかを探す。
 * from の少し手前から lookAhead 文字先までを見て、発話の最後の文字で終わる
 * 局所アラインメントのスコアが最も高い位置を返す。十分に合わなければ null。
 * 同じ言い回しが複数あるときは、手前（from に近いほう）を採る。
 */
export function matchSpokenPosition(
  script: PrompterScript,
  spoken: string,
  from: number,
  lookAhead: number = prompterTuning.lookAhead,
): number | null {
  const tail = Array.from(normalizeForMatch(spoken)).slice(
    -prompterTuning.tailLength,
  );
  // 推定位置は小数になるので、範囲は整数にそろえる。
  const start = Math.max(0, Math.floor(from) - prompterTuning.lookBehind);
  const end = Math.min(script.chars.length, Math.ceil(from + lookAhead));
  const width = end - start;
  if (tail.length * 2 < prompterTuning.minScore || width <= 0) {
    return null;
  }

  let previous = new Array<number>(width + 1).fill(0);
  for (const spokenChar of tail) {
    const current = new Array<number>(width + 1).fill(0);
    for (let column = 1; column <= width; column += 1) {
      const diagonal =
        previous[column - 1] +
        (spokenChar === script.chars[start + column - 1] ? 2 : -2);
      current[column] = Math.max(
        0,
        diagonal,
        previous[column] - 2,
        current[column - 1] - 2,
      );
    }
    previous = current;
  }

  let bestScore = 0;
  let bestColumn = 0;
  for (let column = 1; column <= width; column += 1) {
    if (previous[column] > bestScore) {
      bestScore = previous[column];
      bestColumn = column;
    }
  }
  return bestScore >= prompterTuning.minScore ? start + bestColumn : null;
}

export type PrompterState = {
  /** 認識で確かめた位置（原稿の先頭からの文字数）。 */
  confirmed: number;
  /** 推定の現在位置。戻ることはない。 */
  position: number;
  /** 時間で進めるときの起点の位置と、その時点の発話の累計秒。 */
  anchorPosition: number;
  anchorSeconds: number;
  /** confirmed の位置を話していた時点の、発話の累計秒。読む速さの見積もりに使う。 */
  confirmedSpeechSeconds: number;
  /** 読む速さ（文字/秒）。 */
  rate: number;
};

export function createPrompterState(speechSeconds = 0): PrompterState {
  return {
    confirmed: 0,
    position: 0,
    anchorPosition: 0,
    anchorSeconds: speechSeconds,
    confirmedSpeechSeconds: speechSeconds,
    rate: prompterTuning.rate,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * 話した時間のぶんだけ、推定位置を先へ進める。
 * confirmed のときは、確かめた位置から 1 行ぶんまでしか進めない。
 */
export function advancePrompter(
  state: PrompterState,
  speechSeconds: number,
  mode: PrompterMode = "confirmed",
): PrompterState {
  const moved = Math.max(0, speechSeconds - state.anchorSeconds) * state.rate;
  const target =
    mode === "voice"
      ? state.anchorPosition + moved
      : Math.min(
          state.anchorPosition + moved,
          state.confirmed + prompterTuning.maxLeadChars,
        );
  const position = Math.max(state.position, target);
  return position === state.position ? state : { ...state, position };
}

/**
 * 認識で確かめた位置を反映する。進んだ文字数と話した時間から、読む速さも合わせ直す。
 * 時間で進めた推定のほうが先に行っていたときは、推定位置は戻さず、実際の位置が追いつく
 * まで進めるのを待つ。
 */
export function confirmPrompter(
  state: PrompterState,
  confirmed: number,
  speechSeconds: number,
  mode: PrompterMode = "confirmed",
): PrompterState {
  if (confirmed <= state.confirmed) {
    return state;
  }
  // 届いた文字は少し前の発話なので、そのぶん手前の時刻に置く。
  const heardAt = Math.max(
    state.confirmedSpeechSeconds,
    speechSeconds - prompterTuning.heardDelaySeconds,
  );
  const elapsed = heardAt - state.confirmedSpeechSeconds;
  const rate =
    state.confirmed > 0 && elapsed >= 2
      ? state.rate * 0.6 +
        clamp(
          (confirmed - state.confirmed) / elapsed,
          prompterTuning.minRate,
          prompterTuning.maxRate,
        ) *
          0.4
      : state.rate;
  return advancePrompter(
    {
      confirmed,
      position: Math.max(state.position, confirmed),
      anchorPosition: confirmed,
      anchorSeconds: heardAt,
      confirmedSpeechSeconds: heardAt,
      rate,
    },
    speechSeconds,
    mode,
  );
}

/** 手でページを動かしたとき。その位置から追い直す。 */
export function jumpPrompter(
  state: PrompterState,
  position: number,
  speechSeconds: number,
): PrompterState {
  return {
    confirmed: position,
    position,
    anchorPosition: position,
    anchorSeconds: speechSeconds,
    confirmedSpeechSeconds: speechSeconds,
    rate: state.rate,
  };
}

/**
 * 認識した文字を原稿と照らすときの、探す範囲。
 * 確かめた位置から先を見る。時間で進めた推定が先に行っているときは、そこまで含める。
 */
export function prompterSearchAhead(state: PrompterState): number {
  return (
    Math.ceil(Math.max(0, state.position - state.confirmed)) +
    prompterTuning.lookAhead
  );
}

/**
 * ページ送りに使う「いま読んでいる行」。推定位置がその行に少し入っている行を返す。
 * confirmed のときは、認識で 1 つ手前の行まで確かめてある行までにとどめる（推定だけが
 * 先走って、まだ読んでいない行を消してしまうのを防ぐ）。
 */
export function prompterReadingLine(
  script: PrompterScript,
  state: PrompterState,
  mode: PrompterMode = "confirmed",
): number {
  const estimated = lineAtPosition(
    script,
    Math.max(0, state.position - prompterTuning.lineEntryChars),
  );
  if (mode === "voice") {
    return estimated;
  }
  const confirmed = lineAtPosition(script, state.confirmed);
  return Math.min(estimated, confirmed + 1);
}

/**
 * 原稿の終わりまで読んだか。confirmed のときは認識で確かめられたとき、voice のときは
 * 推定位置が終わりに届いたとき（呼び出し側で、話し終えていることも確かめる）。
 */
export function prompterFinished(
  script: PrompterScript,
  state: PrompterState,
  mode: PrompterMode = "confirmed",
): boolean {
  const end = script.chars.length - prompterTuning.finishChars;
  return mode === "voice"
    ? state.position > 0 && state.position >= end
    : state.confirmed > 0 && state.confirmed >= end;
}
