/**
 * 機械的に直せる崩れだけを直して JSON を読む。
 *
 * スキーマを強制しない経路（Vercel AI Gateway 経由の mercury-3）では、まれに JSON の
 * 文法が崩れる。実測した崩れは、配列の閉じ括弧と次のキーの間のカンマ抜け
 * （…"]"missingInformation":…）。内容は揃っているので、出し直させずに読む。
 *
 * 直すもの: 要素の間のカンマ抜け、余分なカンマ、文字列の中の生の改行やタブ、
 * キーの開き引用符の抜け（…",evidenceUsed":[…）、次のキーの前の閉じ角括弧の抜け
 * （…"要点 3","answer":…）、JSON の前後に付いた文。
 * どれも mercury-3 の出力で実測した崩れ。
 * 直さないもの: エスケープされていない引用符のような、どこが区切りか決められない崩れ。
 * SyntaxError にして、呼び出し側のやり直しに任せる。
 *
 * 途中で終わっている出力（実測: …"可能性がある。","  で終了）は IncompleteJsonError に
 * する。dropIncompleteTail を付けたときだけ、切れた末尾の項目を落として、読めたところ
 * までを返す。足りない項目を補ってよいかは呼び出し側が決める。
 */

export type TolerantJsonOptions = {
  /** 途中で切れた末尾の項目を落として、読めたところまでを返す。 */
  dropIncompleteTail?: boolean;
};

/** 出力が途中で終わっている。 */
export class IncompleteJsonError extends SyntaxError {
  constructor(message: string) {
    super(message);
    this.name = "IncompleteJsonError";
  }
}

const maxDepth = 64;
const numberPattern = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
/** 開き引用符の抜けたキー。英数字の名前の直後にコロンが続くときだけキーとみなす。 */
const bareKeyPattern = /([A-Za-z_][A-Za-z0-9_]*)"?(?=\s*:)/y;
const simpleEscapes = new Map<string, string>([
  ['"', '"'],
  ["\\", "\\"],
  ["/", "/"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
]);

const literals = [
  ["true", true],
  ["false", false],
  ["null", null],
] as const;

class TolerantJsonParser {
  private index = 0;
  private readonly dropIncompleteTail: boolean;

  constructor(
    private readonly text: string,
    options: TolerantJsonOptions,
  ) {
    this.dropIncompleteTail = options.dropIncompleteTail === true;
  }

  parse(): unknown {
    const trimmedStart = this.text.length - this.text.trimStart().length;
    const first = this.text[trimmedStart];
    // 前置きの文が付いていたら、最初の波括弧から読む。
    this.index =
      first === "{" || first === "[" ? trimmedStart : this.text.indexOf("{");
    if (this.index < 0) {
      throw new SyntaxError("JSON のオブジェクトが見つかりません");
    }
    // 後ろに付いた文は読まない。
    return this.parseValue(0);
  }

  private error(message: string): SyntaxError {
    return new SyntaxError(`${message}（位置 ${this.index}）`);
  }

  private incomplete(): IncompleteJsonError {
    return new IncompleteJsonError("JSON が途中で終わっています");
  }

  /** 切れた末尾の項目を落としてよいなら true。入れ物は、読めたところまでで返す。 */
  private dropsTail(error: unknown): boolean {
    if (!this.dropIncompleteTail || !(error instanceof IncompleteJsonError)) {
      return false;
    }
    this.index = this.text.length;
    return true;
  }

  private skipWhitespace(): void {
    while (/\s/.test(this.text[this.index] ?? "")) {
      this.index += 1;
    }
  }

  private parseValue(depth: number): unknown {
    if (depth > maxDepth) {
      throw this.error("入れ子が深すぎます");
    }
    this.skipWhitespace();
    const char = this.text[this.index];
    if (char === undefined) {
      throw this.incomplete();
    }
    if (char === "{") {
      return this.parseObject(depth);
    }
    if (char === "[") {
      return this.parseArray(depth);
    }
    if (char === '"') {
      return this.parseString();
    }
    if (char === "-" || (char >= "0" && char <= "9")) {
      return this.parseNumber();
    }
    const rest = this.text.slice(this.index, this.index + 5);
    for (const [literal, value] of literals) {
      if (rest.startsWith(literal)) {
        this.index += literal.length;
        return value;
      }
      if (
        this.index + rest.length === this.text.length &&
        literal.startsWith(rest)
      ) {
        throw this.incomplete();
      }
    }
    throw this.error("値がありません");
  }

  private parseObject(depth: number): Record<string, unknown> {
    this.index += 1;
    const result: Record<string, unknown> = {};
    for (;;) {
      this.skipWhitespace();
      const char = this.text[this.index];
      if (char === "}") {
        this.index += 1;
        return result;
      }
      if (char === ",") {
        this.index += 1;
        continue;
      }
      let key: string;
      let value: unknown;
      try {
        if (char === undefined) {
          throw this.incomplete();
        }
        key = char === '"' ? this.parseString() : this.parseBareKey();
        this.skipWhitespace();
        if (this.index >= this.text.length) {
          throw this.incomplete();
        }
        if (this.text[this.index] !== ":") {
          throw this.error("コロンがありません");
        }
        this.index += 1;
        value = this.parseValue(depth + 1);
      } catch (error) {
        if (this.dropsTail(error)) {
          return result;
        }
        throw error;
      }
      // JSON.parse と同じく、__proto__ も普通のキーとして持たせる。
      Object.defineProperty(result, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }

  private parseArray(depth: number): unknown[] {
    this.index += 1;
    const result: unknown[] = [];
    for (;;) {
      this.skipWhitespace();
      const char = this.text[this.index];
      if (char === "]") {
        this.index += 1;
        return result;
      }
      if (char === ",") {
        this.index += 1;
        continue;
      }
      try {
        if (char === '"' && depth > 0) {
          const elementStart = this.index;
          const element = this.parseString();
          const elementEnd = this.index;
          this.skipWhitespace();
          if (this.text[this.index] === ":") {
            // 閉じ角括弧の抜け。この文字列は要素ではなく、外側のオブジェクトの次のキー。
            this.index = elementStart;
            return result;
          }
          this.index = elementEnd;
          result.push(element);
        } else {
          result.push(this.parseValue(depth + 1));
        }
      } catch (error) {
        if (this.dropsTail(error)) {
          return result;
        }
        throw error;
      }
    }
  }

  private parseString(): string {
    this.index += 1;
    let result = "";
    let segmentStart = this.index;
    for (;;) {
      const char = this.text[this.index];
      if (char === undefined) {
        throw this.incomplete();
      }
      if (char === '"') {
        result += this.text.slice(segmentStart, this.index);
        this.index += 1;
        return result;
      }
      if (char !== "\\") {
        // 生の改行やタブも、そのまま文字として受け取る。
        this.index += 1;
        continue;
      }
      result += this.text.slice(segmentStart, this.index);
      const escape = this.text[this.index + 1];
      if (escape === undefined) {
        throw this.incomplete();
      }
      if (escape === "u") {
        const hex = this.text.slice(this.index + 2, this.index + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          if (this.index + 2 + hex.length === this.text.length) {
            throw this.incomplete();
          }
          throw this.error("\\u の書き方が正しくありません");
        }
        result += String.fromCharCode(Number.parseInt(hex, 16));
        this.index += 6;
      } else {
        const unescaped = simpleEscapes.get(escape);
        if (unescaped === undefined) {
          throw this.error("エスケープの書き方が正しくありません");
        }
        result += unescaped;
        this.index += 2;
      }
      segmentStart = this.index;
    }
  }

  private parseBareKey(): string {
    bareKeyPattern.lastIndex = this.index;
    const match = bareKeyPattern.exec(this.text);
    if (!match) {
      throw this.error("キーがありません");
    }
    this.index += match[0].length;
    return match[1];
  }

  private parseNumber(): number {
    numberPattern.lastIndex = this.index;
    const match = numberPattern.exec(this.text);
    const end = this.index + (match ? match[0].length : 0);
    // 数値の途中か直後で出力が終わっているときは、桁が続くはずだったのかどうかが分からない。
    if (
      this.text.length - end <= 32 &&
      /^[0-9.eE+-]*$/.test(this.text.slice(end))
    ) {
      throw this.incomplete();
    }
    if (!match) {
      throw this.error("数値の書き方が正しくありません");
    }
    this.index = end;
    return Number(match[0]);
  }
}

export function parseTolerantJson(
  text: string,
  options: TolerantJsonOptions = {},
): unknown {
  return new TolerantJsonParser(text, options).parse();
}
