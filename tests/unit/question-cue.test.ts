import { describe, expect, it } from "vitest";

import {
  buildCueQuestion,
  findQuestionCue,
  pickCueUtterances,
  stripLeadingCueMarker,
  textCoverage,
  topicOverlap,
  type CueUtterance,
} from "@/lib/glasses/question-cue";

const topicOf = (text: string, final = true) =>
  findQuestionCue(text, { final })?.topic ?? null;

describe("question cue in the wearer's own words", () => {
  it("finds the topic said before 「そうですね」", () => {
    expect(topicOf("挫折、、そうですね、")).toBe("挫折");
    expect(topicOf("挫折。そうですね。")).toBe("挫折");
    expect(topicOf("えー、強み、そうですね")).toBe("強み");
    expect(topicOf("志望理由ですね、そうですね、")).toBe("志望理由");
    expect(topicOf("学生時代に頑張ったこと、そうですね")).toBe(
      "学生時代に頑張ったこと",
    );
    // 並べた話題はひとつにまとめる。
    expect(topicOf("目標と、前提、、そうですね")).toBe("目標と前提");
  });

  it("finds the topic said after 「そうですね」", () => {
    expect(topicOf("そうですね、志望理由、")).toBe("志望理由");
    expect(topicOf("そうですね、趣味と言いますか、")).toBe("趣味");
    expect(topicOf("はい、そうですね、なぜ当社か、")).toBe("なぜ当社か");
    expect(topicOf("そうですね、学生時代に一番頑張ったことですね。")).toBe(
      "学生時代に一番頑張ったこと",
    );
    // 発話の頭の「そ」が前の区切りに回っても見つける。
    expect(topicOf("うですね、強み、")).toBe("強み");
    // 言い終わりの句点がなくても、確定した発話なら話題とみなす。
    expect(topicOf("そうですね、志望理由")).toBe("志望理由");
    // 決まった話題でないものは、そこで言い終えたときだけ話題とみなす。
    expect(topicOf("そうですね、サスケの魅力。")).toBe("サスケの魅力");
    expect(topicOf("そうですね、サスケの魅力、私は")).toBeNull();
    // 話題の途中に読点が入っても、ひとつの話題として見る。
    expect(topicOf("そうですね。もう一回できたら、どう変えるか。")).toBe(
      "もう一回できたらどう変えるか",
    );
    expect(
      findQuestionCue("そうですね。もう一回できたら、どう変えるか。", {
        final: true,
        strict: true,
      })?.topic,
    ).toBe("もう一回できたらどう変えるか");
    expect(topicOf("もう一回できたら、どう変えるか、そうですね")).toBe(
      "もう一回できたらどう変えるか",
    );
    expect(topicOf("そうですね、私の場合は、そこで工夫しました")).toBeNull();
  });

  it("waits while the topic is still being spoken", () => {
    expect(topicOf("そうですね、志望理", false)).toBeNull();
    expect(topicOf("そうですね、志望理由、えーと", false)).toBe("志望理由");
  });

  it("accepts a keyword said on its own", () => {
    expect(findQuestionCue("強み。", { final: true })).toMatchObject({
      topic: "強み",
      kind: "keyword",
    });
    expect(topicOf("弱みですね")).toBe("弱み");
    expect(topicOf("志望理由は")).toBe("志望理由");
    // 決まった話題でない言葉だけでは出さない。
    expect(topicOf("サスケ。")).toBeNull();
    // 長い発話の中のキーワードは、答えている途中の言葉として扱う。
    expect(topicOf("私の強みは課題を自分ごととして捉える力です")).toBeNull();
    // 自分のことから始まる言い方は、答えの始まり（読み上げの途中で区切れたもの）。
    expect(topicOf("私の強みは、")).toBeNull();
    expect(topicOf("そうですね、私の強みは、")).toBeNull();
    // 話している途中の文字は、キーワードだけでは出さない。
    expect(topicOf("強み", false)).toBeNull();
  });

  it("takes an answer that starts with the topic for an answer right after a question", () => {
    const answer = "そうですね。趣味は、ゲーム開発です。";
    // 質問を聞き取れていないときは、言い直しとして受け付ける。
    expect(findQuestionCue(answer, { final: true })?.topic).toBe("趣味");
    // 質問を出したばかりなら、答え始めとみなす。
    expect(findQuestionCue(answer, { final: true, strict: true })).toBeNull();
    expect(
      findQuestionCue("趣味は、そうですね、ゲーム開発です。", {
        final: true,
        strict: true,
      }),
    ).toBeNull();
    const hedged =
      "そうですね。趣味と言いますか、私はサスケを見るのが好きでして。";
    expect(findQuestionCue(hedged, { final: true })?.topic).toBe("趣味");
    expect(findQuestionCue(hedged, { final: true, strict: true })).toBeNull();
    expect(
      findQuestionCue("そうですね、ゲーム開発です。", {
        final: true,
        strict: true,
      }),
    ).toBeNull();
    // 助詞の付かない言い直しは、質問を出したばかりでも受け付ける。
    expect(
      findQuestionCue("そうですね、自己PR、", { final: true, strict: true })
        ?.topic,
    ).toBe("自己PR");
    expect(
      findQuestionCue("挫折、そうですね", { final: true, strict: true })?.topic,
    ).toBe("挫折");
    expect(
      findQuestionCue("そうですね、志望動機ですね", {
        final: true,
        strict: true,
      })?.topic,
    ).toBe("志望動機");
  });

  it("still finds the topic when the transcript drops the ね of そうですね", () => {
    // 「そうですね、得られたもの」が「そうです。」「得られたもの」の 2 つの区切りになった。
    expect(
      findQuestionCue("そうです。得られたもの", { final: true })?.topic,
    ).toBe("得られたもの");
    expect(findQuestionCue("挫折、そうです。", { final: true })?.topic).toBe(
      "挫折",
    );
    // 返事の「そうです。」のあとが自分のことや言いかけなら、言い直しではない。
    expect(
      findQuestionCue("そうです。私はチームで開発しました。", { final: true }),
    ).toBeNull();
    expect(findQuestionCue("そうですか。", { final: true })).toBeNull();
  });

  it("takes a keyword alone only when the utterance is mostly that keyword", () => {
    expect(findQuestionCue("取り組み", { final: true })?.topic).toBe(
      "取り組み",
    );
    expect(findQuestionCue("強みですね", { final: true })?.topic).toBe("強み");
    // 答えの途中で区切れたかけら。
    expect(findQuestionCue("周囲を巻き込みながら", { final: true })).toBeNull();
  });

  it("ignores ordinary uses of 「そうですね」", () => {
    expect(topicOf("そうですね。")).toBeNull();
    expect(topicOf("はい、そうですね、")).toBeNull();
    expect(topicOf("そうですね、やっぱり自分も、")).toBeNull();
    expect(topicOf("そうですね、私自身、サスケを見るのが好きで")).toBeNull();
    expect(topicOf("そうですね、私は、")).toBeNull();
    expect(topicOf("ありがとうございます。そうですね、")).toBeNull();
    expect(topicOf("そうですね、まず、")).toBeNull();
    expect(topicOf("難しいですね。そうですね、")).toBeNull();
    // 「そうですね」の言いかけ（組そうですね）を話題に含めない。
    expect(topicOf("組そうですね。そうですね")).toBeNull();
    // 話している途中の口ぐせは言い直しとみなさない。
    expect(
      topicOf(
        "私の強みは、課題を自分事として捉え、周囲を巻き込みながら形にする力です。そうですね、",
      ),
    ).toBeNull();
  });
});

describe("question built from the cue", () => {
  it("uses a standard question for a common topic", () => {
    expect(buildCueQuestion("挫折")).toBe(
      "これまでの挫折経験と、それをどう乗り越えたかを教えてください。",
    );
    expect(buildCueQuestion("当社の志望理由")).toBe(
      "なぜ当社を志望するのですか。",
    );
    expect(buildCueQuestion("強み")).toBe("あなたの強みは何ですか。");
  });

  it("knows the topics asked in real mock interviews", () => {
    const cue = (text: string) =>
      buildCueQuestion(findQuestionCue(text, { final: true })?.topic ?? "");
    expect(cue("質問、、そうですね、")).toBe("最後に何か質問はありますか。");
    expect(cue("社会人と学生の違い、そうですね")).toBe(
      "社会人と学生の違いは何だと思いますか。",
    );
    expect(cue("そうですね、休日の過ごし方ですね")).toBe(
      "休日はどのように過ごしていますか。",
    );
    expect(cue("成功体験、そうですね")).toBe(
      "これまでの成功体験を教えてください。",
    );
    expect(cue("同業他社、そうですね")).toBe(
      "同業他社がある中で、当社に魅力を感じる理由を教えてください。",
    );
    expect(cue("そうですね、仕事内容ですね")).toBe(
      "入社後、どのような仕事を希望しますか。",
    );
    expect(cue("エントリーしている会社数ですね、そうですね")).toBe(
      "他社の選考状況を教えてください。",
    );
  });

  it("prefers what the interviewer was heard saying, when it matches", () => {
    const heard = "今まで何か挫折経験って言われるものは何かありますか?";
    expect(buildCueQuestion("挫折", heard)).toBe(heard);
    // 聞き取れた文が話題と合わない（聞き違い）なら使わない。
    expect(
      buildCueQuestion(
        "最近気になったニュース",
        "なんか単品ピンナッツにって何かございますか?",
      ),
    ).toBe("最近気になったニュースは何ですか。");
  });

  it("accepts any noun-like topic, and a one-character keyword", () => {
    expect(topicOf("あなたらしさ、そうですね")).toBe("あなたらしさ");
    expect(topicOf("他の人との違い、そうですね")).toBe("他の人との違い");
    expect(topicOf("夢、そうですね")).toBe("夢");
    expect(buildCueQuestion("夢")).toBe("将来の夢を教えてください。");
    expect(buildCueQuestion("将来の夢")).toBe("将来の夢を教えてください。");
    // 形容詞は話題にしない（「難しい、そうですね」は相づち）。
    expect(topicOf("難しい、そうですね")).toBeNull();
  });

  it("tells whether the topic came after 「そうですね」", () => {
    expect(
      findQuestionCue("そうですね、志望理由、", { final: true })?.markerFirst,
    ).toBe(true);
    expect(
      findQuestionCue("挫折、そうですね", { final: true })?.markerFirst,
    ).toBe(false);
    expect(findQuestionCue("強み。", { final: true })?.markerFirst).toBe(false);
  });

  it("finds any restated topic, also right after a question was shown", () => {
    const restated: Array<[string, string]> = [
      [
        "そうですね、チームで働く上で大切にしていること",
        "チームで働く上で大切にしていること",
      ],
      ["リーダーシップ、そうですね", "リーダーシップ"],
      ["そうですね、卒業論文のテーマ", "卒業論文のテーマ"],
      ["アルバイト経験、そうですね", "アルバイト経験"],
      ["そうですね、なぜその研究室を選んだか", "なぜその研究室を選んだか"],
      ["そうですね、10年後の姿", "10年後の姿"],
      ["最近読んだ本、そうですね", "最近読んだ本"],
      ["そうですね、意見が対立したときの対応", "意見が対立したときの対応"],
      [
        "そうですね、プログラミングを始めたきっかけ",
        "プログラミングを始めたきっかけ",
      ],
      ["AIの活用、そうですね", "AIの活用"],
      ["そうですね、第一志望かどうか", "第一志望かどうか"],
      ["そうですね、転勤について", "転勤"],
      ["転勤について、そうですね", "転勤"],
      ["そうですね、大学生活で一番の思い出", "大学生活で一番の思い出"],
    ];
    for (const strict of [false, true]) {
      for (const [text, topic] of restated) {
        expect(findQuestionCue(text, { final: true, strict })?.topic).toBe(
          topic,
        );
      }
    }
  });

  it("does not take the start of an answer for a restated topic", () => {
    const answers = [
      "そうですね、私の強みは、",
      "そうですね、学生時代には",
      "そうですね、結論から申し上げますと、",
      "そうですね、大学では情報系の研究室に所属しており、",
      "そうですね、具体的には",
      "そうですね、おっしゃる通りです。",
      "そうですね、難しいですね。",
      "そうですね、一つ目は",
      "そうですね、課題を自分事として捉え、",
      "そうですね、チームで開発した際に、",
      "そうですね、今振り返ると、",
      "そうですね、いくつかありますが、",
    ];
    for (const strict of [false, true]) {
      for (const text of answers) {
        expect(findQuestionCue(text, { final: true, strict })).toBeNull();
      }
    }
  });

  it("drops the 「そうですね」 that ends a restatement already used", () => {
    expect(stripLeadingCueMarker("そうですね、")).toBe("");
    expect(
      stripLeadingCueMarker("えー、そうですね。現場の課題のヒアリング"),
    ).toBe("現場の課題のヒアリング");
    expect(stripLeadingCueMarker("得られたもの")).toBe("得られたもの");
  });

  it("measures how closely the topic is written in the answer being read", () => {
    const answer = "大学2年の夏、私は自治体と組んで検知システムを作りました。";
    expect(textCoverage("大学2年の夏", answer)).toBe(1);
    expect(
      textCoverage("得られたもの", "この経験から得たものは大きいです。"),
    ).toBeLessThan(0.8);
  });

  it("asks about any other topic as it was said", () => {
    expect(buildCueQuestion("サスケの魅力")).toBe(
      "「サスケの魅力」について教えてください。",
    );
  });

  it("measures how much of the topic appears in a question", () => {
    expect(
      topicOverlap("志望理由", "当社を志望された理由を教えてください"),
    ).toBe(1);
    expect(topicOverlap("趣味", "学生時代に力を入れたことは何ですか")).toBe(0);
    expect(
      topicOverlap(
        "目標前提",
        "その時の目標・前提も含めてお話しいただいてよろしいですか",
      ),
    ).toBe(1);
  });
});

describe("picking the wearer's utterances for a restated topic", () => {
  const at = (seconds: number) => seconds * 1000;
  const own = (id: string, text: string, seconds: number): CueUtterance => ({
    id,
    text,
    createdAt: at(seconds),
    own: true,
  });
  const other = (id: string, text: string, seconds: number): CueUtterance => ({
    id,
    text,
    createdAt: at(seconds),
    own: false,
  });
  const joined = (picked: ReturnType<typeof pickCueUtterances>) =>
    picked.utterances.map((utterance) => utterance.text).join("");

  it("ignores the wearer's voice leaking into the interviewer's side", () => {
    // 「そうですね、得られたもの」の間に、相手側にもれた「ですね。」が入った。
    const picked = pickCueUtterances(
      [
        own("a", "そうですね。", 57.9),
        other("b", "ですね。", 58.4),
        own("c", "得られたもの", 59.5),
      ],
      { now: at(59.6), usedIds: new Set() },
    );
    expect(joined(picked)).toBe("そうですね。得られたもの");
    // もれた声が長くても、本人の言ったことと同じなら面接官の発話とみなさない。
    const leaked = pickCueUtterances(
      [
        own("x", "目標と前提。", 16.9),
        other("y", "目標と前提", 17.2),
        own("z", "そうですね。", 18.1),
      ],
      { now: at(18.2), usedIds: new Set() },
    );
    expect(joined(leaked)).toBe("目標と前提。そうですね。");
  });

  it("looks only after the interviewer last spoke", () => {
    const picked = pickCueUtterances(
      [
        own("a", "趣味です。", 10),
        other("b", "では志望理由を教えてください。", 12),
        own("c", "そうですね。", 14),
      ],
      { now: at(14.1), usedIds: new Set() },
    );
    expect(picked.utterances.map((utterance) => utterance.id)).toEqual(["c"]);
  });

  it("takes the 「そうですね」 right after a used restatement as its end", () => {
    // 「挫折、そうですね、」の「挫折」で質問を出したあと、「そうですね、」が別に届いた。
    const picked = pickCueUtterances(
      [own("a", "挫折", 28.4), own("b", "そうですね、", 29.9)],
      { now: at(30), usedIds: new Set(["a"]) },
    );
    expect(picked.consumed).toEqual(["b"]);
    expect(picked.utterances).toEqual([]);
    expect(picked.followsCue).toBe(true);
    // 続く答え（「現場の課題のヒアリングから要件定義、…」）を別の話題の言い直しにしない。
    const later = pickCueUtterances(
      [
        own("a", "挫折", 28.4),
        own("b", "そうですね、", 29.9),
        own("c", "現場の課題のヒアリングから要件定義", 34.3),
      ],
      { now: at(34.4), usedIds: new Set(["a", "b"]) },
    );
    expect(
      findQuestionCue(joined(later), { final: true, strict: true }),
    ).toBeNull();
    // 答えの頭の「そうですね」も、同じく外す。
    const merged = pickCueUtterances(
      [
        own("a", "挫折", 28.4),
        own("b", "そうですね、現場の課題のヒアリングから要件定義", 31),
      ],
      { now: at(31.1), usedIds: new Set(["a"]) },
    );
    expect(joined(merged)).toBe("現場の課題のヒアリングから要件定義");
  });
});
