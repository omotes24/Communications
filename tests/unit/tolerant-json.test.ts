import { describe, expect, it } from "vitest";

import { IncompleteJsonError, parseTolerantJson } from "@/lib/ai/tolerant-json";

describe("tolerant JSON reader", () => {
  it("reads valid JSON exactly as JSON.parse does", () => {
    const documents = [
      '{"a":1,"b":[true,false,null],"c":{"d":"e"}}',
      ' {\n  "question": "志望理由は？",\n  "points": ["結論", "経緯", "今後"],\n  "caution": null\n}\n',
      '{"text":"引用符 \\" と 円記号 \\\\ と 改行 \\n と タブ \\t と \\u3042\\uD83D\\uDE00"}',
      '{"n":[0,-1,3.25,1e3,-2.5E-2],"empty":{},"list":[]}',
      "[]",
      '[{"a":[[1],[2,[3]]]}]',
      '{"__proto__":{"polluted":true},"constructor":"x"}',
    ];
    for (const document of documents) {
      expect(parseTolerantJson(document)).toEqual(JSON.parse(document));
    }
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  it("reads the reply that was observed with a comma missing before a key", () => {
    const broken =
      '{"question":"最後に、何か質問はありますか。","talkingPoints":["a","b","c"],"answer":"はい、1点あります。","evidenceUsed":["会社調査メモ","企業姿勢"]"missingInformation":[],"caution":null}';
    expect(() => JSON.parse(broken)).toThrow();
    expect(parseTolerantJson(broken)).toEqual({
      question: "最後に、何か質問はありますか。",
      talkingPoints: ["a", "b", "c"],
      answer: "はい、1点あります。",
      evidenceUsed: ["会社調査メモ", "企業姿勢"],
      missingInformation: [],
      caution: null,
    });
  });

  it("repairs other mechanical slips", () => {
    // 文字列どうし、閉じ波括弧と次のキーの間のカンマ抜け。
    expect(parseTolerantJson('{"a":"x""b":{"c":1}"d":[1 2 "3"]}')).toEqual({
      a: "x",
      b: { c: 1 },
      d: [1, 2, "3"],
    });
    // キーの開き引用符の抜け（実測: …学びました。",evidenceUsed":[…）。
    expect(
      parseTolerantJson(
        '{"answer":"学びました。",evidenceUsed":["a"],caution:null}',
      ),
    ).toEqual({ answer: "学びました。", evidenceUsed: ["a"], caution: null });
    // 次のキーの前の閉じ角括弧の抜け。
    expect(
      parseTolerantJson('{"points":["a","b","c","answer":"本文","x":[1,2]}'),
    ).toEqual({ points: ["a", "b", "c"], answer: "本文", x: [1, 2] });
    expect(parseTolerantJson('{"a":[["x","y" "b":1,"c":["z"]}')).toEqual({
      a: [["x", "y"]],
      b: 1,
      c: ["z"],
    });
    // 余分なカンマ。
    expect(parseTolerantJson('{"a":[1,2,],"b":null,}')).toEqual({
      a: [1, 2],
      b: null,
    });
    // 文字列の中の生の改行とタブ。
    expect(parseTolerantJson('{"a":"1行目\n2行目\tタブ"}')).toEqual({
      a: "1行目\n2行目\tタブ",
    });
    // 前後に付いた文。
    expect(
      parseTolerantJson('以下が出力です。\n{"a":1}\n以上です。{"b":2}'),
    ).toEqual({ a: 1 });
  });

  it("refuses what cannot be repaired safely", () => {
    const unreadable = [
      "",
      "回答できません。",
      '{"answer"}',
      '{"answer":"彼は"はい"と言った"}',
      '{"answer":"\\x"}',
      '{"answer":"\\u12"}',
      '{"a":1,回答:"英数字でないキー"}',
      '{"a":1,answer "コロンがない"}',
      '{"a":tru}',
      '{"a":-}',
      `${"[".repeat(80)}1${"]".repeat(80)}`,
    ];
    for (const text of unreadable) {
      expect(() => parseTolerantJson(text), text).toThrow(SyntaxError);
    }
  });

  it("reports a reply that ends halfway, and reads up to there only on request", () => {
    const cases: Array<[string, unknown]> = [
      // 実測した終わり方。本文のあとの付記の途中で終わっている。
      [
        '{"question":"q","answer":"本文。","evidenceUsed":["x","y"],"missingInformation":["深掘りされる可能性がある。","',
        {
          question: "q",
          answer: "本文。",
          evidenceUsed: ["x", "y"],
          missingInformation: ["深掘りされる可能性がある。"],
        },
      ],
      ['{"answer":"途中で終わっている', {}],
      ['{"a":1,"answer":"エスケープの途中\\', { a: 1 }],
      ['{"a":1,"b":"\\u30', { a: 1 }],
      ['{"a":"x","b', { a: "x" }],
      ['{"a":"x","b"', { a: "x" }],
      ['{"a":"x","b":', { a: "x" }],
      ['{"a":"x","b":nu', { a: "x" }],
      ['{"a":"x","b":-', { a: "x" }],
      // 末尾で終わる数値は、桁が続くはずだったのかが分からないので落とす。
      ['{"a":{"b":[1,2', { a: { b: [1] } }],
      ['{"a":{"b":[1,2]', { a: { b: [1, 2] } }],
      ['{"a":"x","b":null', { a: "x", b: null }],
      ["{", {}],
    ];
    for (const [text, readSoFar] of cases) {
      expect(() => parseTolerantJson(text), text).toThrow(IncompleteJsonError);
      expect(
        parseTolerantJson(text, { dropIncompleteTail: true }),
        text,
      ).toEqual(readSoFar);
    }
    // 途中で終わっているのではない崩れは、読めたところまでにもしない。
    expect(() =>
      parseTolerantJson('{"a":1,"b":"彼は"はい"と', {
        dropIncompleteTail: true,
      }),
    ).toThrow(SyntaxError);
  });

  it("never hangs or fails in another way, wherever the reply is cut or damaged", () => {
    const document = JSON.stringify({
      question: "志望理由は何でしょうか。",
      talkingPoints: ["結論", '経緯 "引用"', "入社後"],
      answer: "私が志望する理由は、\n長期で顧客に関われるからです。",
      evidenceUsed: ["会社調査メモ", "企業姿勢"],
      missingInformation: [],
      score: { fit: 0.85, rank: -12, flags: [true, false, null] },
      caution: null,
    });
    const full = JSON.parse(document) as Record<string, unknown>;
    for (let length = 0; length < document.length; length += 1) {
      const cut = document.slice(0, length);
      // 途中で切れた出力は、必ず「途中で終わっている」と報告する。
      expect(() => parseTolerantJson(cut), cut).toThrow(
        length === 0 ? SyntaxError : IncompleteJsonError,
      );
      if (length === 0) {
        continue;
      }
      // 読めたところまでの値は、元の値に含まれるキーだけを持つ。
      const read = parseTolerantJson(cut, {
        dropIncompleteTail: true,
      }) as Record<string, unknown>;
      for (const key of Object.keys(read)) {
        expect(Object.keys(full), cut).toContain(key);
      }
      // 文字列と、閉じ括弧まで届いた値は、元の値と一致する。
      for (const key of ["question", "answer", "caution"]) {
        if (key in read) {
          expect(read[key], cut).toEqual(full[key]);
        }
      }
    }
    // 1 文字欠けた出力は、読めるか SyntaxError になるかのどちらか。
    for (let index = 0; index < document.length; index += 1) {
      const damaged = document.slice(0, index) + document.slice(index + 1);
      for (const dropIncompleteTail of [false, true]) {
        try {
          parseTolerantJson(damaged, { dropIncompleteTail });
        } catch (error) {
          expect(error, damaged).toBeInstanceOf(SyntaxError);
        }
      }
    }
  });
});
