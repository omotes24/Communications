import { describe, expect, it } from "vitest";

import {
  buildCueQuestion,
  findQuestionCue,
  topicOverlap,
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
