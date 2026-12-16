import { describe, expect, it } from "vitest";

import {
  areSimilarTranscriptSubmitFingerprints,
  buildHeardContext,
  createTranscriptSubmitFingerprint,
  createTranscriptSubmitKey,
  extractLikelyInterviewQuestion,
  findRecentTranscriptSubmitFingerprint,
  heardContextMaxLength,
  isShortFollowUpQuestion,
  isSubmittableTranscript,
  looksCompleteInterviewQuestion,
  looksLikeInterviewQuestion,
  normalizeTranscriptForSubmit,
  remoteTranscriptAutoSubmitDelayMs,
  remoteTranscriptDuplicateWindowMs,
  remoteTranscriptMinimumAutoSubmitGapMs,
  remoteTranscriptQuestionCueDelayMs,
} from "@/components/audio/transcript-auto-submit";
import {
  formatTranscriptItemsForReading,
  heardContextFor,
  mergeTranscriptItemsForReading,
} from "@/components/audio/transcript-items";

describe("transcript auto submit helpers", () => {
  it("normalizes and filters tiny partial transcripts", () => {
    expect(normalizeTranscriptForSubmit("  自己紹介から\nお願いします  ")).toBe(
      "自己紹介からお願いします",
    );
    expect(isSubmittableTranscript("はい")).toBe(false);
    expect(isSubmittableTranscript("自己紹介をお願いします")).toBe(true);
  });

  it("removes unnatural spaces inside Japanese transcripts", () => {
    expect(
      normalizeTranscriptForSubmit(
        "では 自己紹介を 分程度でお願いします。 学生時代最も この力を入れたことは何ですか? AI いや機械学習の研究 で 最も黒 した地点は何ですか? なぜ 技術職を死亡しているの ですか?",
      ),
    ).toBe(
      "では自己紹介を分程度でお願いします。学生時代最もこの力を入れたことは何ですか?AI いや機械学習の研究で最も苦労した地点は何ですか?なぜ技術職を志望しているのですか?",
    );
    expect(normalizeTranscriptForSubmit("脂肪動機を教えてください。")).toBe(
      "志望動機を教えてください。",
    );
  });

  it("uses text content in the submit key so extended partials can resubmit", () => {
    expect(createTranscriptSubmitKey("pending", "自己紹介")).not.toBe(
      createTranscriptSubmitKey("pending", "自己紹介をお願いします"),
    );
    expect(
      createTranscriptSubmitFingerprint("では 自己紹介をお願いします。"),
    ).toBe(createTranscriptSubmitFingerprint("自己紹介をお願いします"));
    expect(remoteTranscriptDuplicateWindowMs).toBe(60_000);
    expect(remoteTranscriptAutoSubmitDelayMs).toBe(2200);
  });

  it("deduplicates repeated remote questions with noisy prefixes", () => {
    const fullQuestion = createTranscriptSubmitFingerprint(
      "学校ってさんの天才の志望動機を教えてください。",
    );
    const coreQuestion =
      createTranscriptSubmitFingerprint("志望動機を教えてください。");
    expect(
      areSimilarTranscriptSubmitFingerprints(fullQuestion, coreQuestion),
    ).toBe(true);
    expect(
      areSimilarTranscriptSubmitFingerprints(
        createTranscriptSubmitFingerprint("強みを教えてください。"),
        createTranscriptSubmitFingerprint("弱みを教えてください。"),
      ),
    ).toBe(false);
    // 丁寧な結びが同じだけの、別の質問は同じとみなさない。
    expect(
      areSimilarTranscriptSubmitFingerprints(
        createTranscriptSubmitFingerprint(
          "まず初めに、ちょっと自己紹介簡単にいただいてもよろしいですか？",
        ),
        createTranscriptSubmitFingerprint(
          "まずはじめに学生時代一番頑張ったことを一言でお話いただいてもよろしいですか？",
        ),
      ),
    ).toBe(false);
    // 結びの前まで同じなら、同じ質問（頭の聞き違いだけが違う）。
    expect(
      areSimilarTranscriptSubmitFingerprints(
        createTranscriptSubmitFingerprint(
          "では学生時代一番頑張ったことを一言でお話いただいてもよろしいですか？",
        ),
        createTranscriptSubmitFingerprint(
          "学生自体一番頑張ったことを一言でお話いただいてもよろしいですか",
        ),
      ),
    ).toBe(true);

    const now = Date.now();
    const fingerprints = new Map([[fullQuestion, now]]);
    expect(
      findRecentTranscriptSubmitFingerprint(
        fingerprints,
        coreQuestion,
        now + 1000,
        remoteTranscriptDuplicateWindowMs,
      ),
    ).toBe(fullQuestion);
    expect(
      findRecentTranscriptSubmitFingerprint(
        fingerprints,
        coreQuestion,
        now + remoteTranscriptDuplicateWindowMs + 1,
        remoteTranscriptDuplicateWindowMs,
      ),
    ).toBeNull();
  });

  it("detects interview question cues before the transcript is finalized", () => {
    expect(
      looksLikeInterviewQuestion("ではまず簡単な自己紹介からお願いします。"),
    ).toBe(true);
    expect(looksLikeInterviewQuestion("本日はよろしくお願いいたします。")).toBe(
      false,
    );
    expect(remoteTranscriptQuestionCueDelayMs).toBe(1400);
  });

  it("detects common Japanese interview question variations", () => {
    expect(
      looksLikeInterviewQuestion(
        "他社の企業と比べてなぜ弊社を選ばれたのですか?",
      ),
    ).toBe(true);
    expect(
      looksLikeInterviewQuestion("学生時代に力を入れたことを教えてください"),
    ).toBe(true);
    expect(
      looksLikeInterviewQuestion("研究で工夫した点について聞かせてください"),
    ).toBe(true);
    expect(
      looksLikeInterviewQuestion(
        "なぜエンジニア職ではなくビジネス職を志望しているのですか",
      ),
    ).toBe(true);
    expect(
      looksLikeInterviewQuestion(
        "当社であなたの強みがどう生きるか教えてください",
      ),
    ).toBe(true);
    expect(looksLikeInterviewQuestion("志望動機を教えてください。")).toBe(true);
    expect(looksCompleteInterviewQuestion("脂肪動機を教えてください。")).toBe(
      true,
    );
    expect(
      looksLikeInterviewQuestion("日本にある次の数を推定してみてください"),
    ).toBe(true);
    expect(looksLikeInterviewQuestion("本日はよろしくお願いいたします。")).toBe(
      false,
    );
    expect(looksCompleteInterviewQuestion("どのような工夫をして")).toBe(false);
    expect(
      looksCompleteInterviewQuestion(
        "どのような工夫をして生徒さんを集めましたか?",
      ),
    ).toBe(true);
    expect(
      looksLikeInterviewQuestion("質問をもうちょっと簡潔にしてください"),
    ).toBe(false);
    expect(remoteTranscriptMinimumAutoSubmitGapMs).toBe(1500);
  });

  it("extracts the latest question segment from noisy interviewer text", () => {
    expect(
      extractLikelyInterviewQuestion(
        "ありがとうございます。続いて、他社の企業と比べてなぜ弊社を選ばれたのですか?",
      ),
    ).toBe("他社の企業と比べてなぜ弊社を選ばれたのですか?");
    expect(
      extractLikelyInterviewQuestion(
        "では面接を始めます。まず簡単な自己紹介からお願いします。",
      ),
    ).toBe("簡単な自己紹介からお願いします。");
    expect(
      extractLikelyInterviewQuestion(
        "はい、ありがとうございます。承知しました。",
      ),
    ).toBe("");
  });

  it("extracts the question from long unpunctuated interviewer speech", () => {
    expect(
      extractLikelyInterviewQuestion(
        "本日はよろしくお願いします 今日は研究内容や学生時代の経験について順番に伺います まず最初に簡単な自己紹介からお願いします",
      ),
    ).toBe("簡単な自己紹介からお願いします");
    expect(
      extractLikelyInterviewQuestion(
        "ここまでの説明はよく分かりました 研究ではデータの扱いや分析の工夫が多かったと思いますが その経験を当社でどう活かせると思いますか",
      ),
    ).toBe("その経験を当社でどう活かせると思いますか");
  });

  it("keeps the subject when a long question contains internal cue words", () => {
    expect(
      extractLikelyInterviewQuestion(
        "ありがとうございます 続いてあなたの弱みとそれをどう改善しているかを教えてください",
      ),
    ).toBe("あなたの弱みとそれをどう改善しているかを教えてください");
  });

  it("does not include the candidate answer after an earlier detected question", () => {
    expect(
      extractLikelyInterviewQuestion(
        "では自己紹介をお願いします。はい、表紘太朗と申します。慶應義塾大学で機械学習の研究をしています。",
      ),
    ).toBe("自己紹介をお願いします。");
  });

  it("ignores meta speech and extracts the latest complete question", () => {
    expect(
      normalizeTranscriptForSubmit(
        "学生時代に取り組んだ経験を教えてください。ください",
      ),
    ).toBe("学生時代に取り組んだ経験を教えてください。");
    expect(
      extractLikelyInterviewQuestion(
        "同じ質問でいい では学生時代中チームで取り組んだ経験を教えてください。ください トリガーワード ああ では塾事業を新しく始めるに当たって最初の生徒さんを確保する上でどのような工夫をして生徒さんを集めましたか? あれ? 質問もちょっともうちょっと簡潔に MCテーマで推定してください。時間は5分差し上げます。ごめん、もう一回言うわ。はいでは日本にある次の数を推定してみてください。考える時間は5分差し上げます。",
      ),
    ).toBe("日本にある次の数を推定してみてください。");
  });

  it("merges adjacent finalized transcript fragments for reading", () => {
    const merged = mergeTranscriptItemsForReading([
      {
        id: "3",
        source: "remote",
        text: "弱み弱みを教えてください。",
        final: true,
        createdAt: 3000,
      },
      {
        id: "2",
        source: "remote",
        text: "あなたの",
        final: true,
        createdAt: 2000,
      },
      {
        id: "1",
        source: "remote",
        text: "面白いですね。",
        final: true,
        createdAt: 1000,
      },
    ]);

    expect(merged.map((item) => item.text)).toEqual([
      "面白いですね。あなたの弱みを教えてください。",
    ]);
    expect(extractLikelyInterviewQuestion(merged[0]?.text ?? "")).toBe(
      "あなたの弱みを教えてください。",
    );
    expect(formatTranscriptItemsForReading(merged)).toBe(
      "面白いですね。あなたの弱みを教えてください。",
    );
  });
});

describe("question endings beyond ですか", () => {
  const complete = (text: string) => looksCompleteInterviewQuestion(text);

  it("treats hedged and negative polite endings as complete questions", () => {
    expect(complete("その経験の中で一番大変だったことは何ですかね。")).toBe(
      true,
    );
    expect(complete("当社を志望された理由は何でしょうかね")).toBe(true);
    expect(complete("チームをまとめた経験はありますかね。")).toBe(true);
    expect(complete("もう少し詳しく聞かせてもらえませんか。")).toBe(true);
    expect(complete("そのとき周りの反応はどうでしたか")).toBe(true);
    expect(complete("ほかに工夫した点はありませんでしたか。")).toBe(true);
    expect(complete("それは本当に自分の力だったと言えるだろうか。")).toBe(true);
  });

  it("accepts question endings with or without question marks", () => {
    expect(complete("入社後はどんな仕事をしたいですか？")).toBe(true);
    expect(complete("入社後はどんな仕事をしたいですか")).toBe(true);
    expect(complete("入社後はどんな仕事をしたいですかね？")).toBe(true);
    expect(complete("入社後はどんな仕事をしたいでしょうか？")).toBe(true);
    expect(complete("入社後はどんな仕事をしたいと思う？")).toBe(true);
  });

  it("treats soft endings as questions only together with a question word", () => {
    expect(complete("チームで動くとき、どんな役割が多いのかな。")).toBe(true);
    expect(complete("この点については、いかがでしょう。")).toBe(true);
    expect(complete("なぜその研究テーマを選んだのか")).toBe(true);
    expect(looksLikeInterviewQuestion("それは良い経験だったでしょう。")).toBe(
      false,
    );
    expect(looksLikeInterviewQuestion("明日は晴れるといいかな。")).toBe(false);
  });

  it("treats indirect requests as complete questions", () => {
    expect(complete("入社後にやりたいことを伺いたいんですが。")).toBe(true);
    expect(complete("研究の内容を簡単に教えてほしいです")).toBe(true);
    expect(complete("学生時代の経験についてお聞きしたいと思います。")).toBe(
      true,
    );
    expect(complete("志望動機をお話しいただければと思います。")).toBe(true);
    expect(complete("ご自身の強みをご紹介ください。")).toBe(true);
    expect(complete("自己紹介をお願いできればと思います")).toBe(true);
    // 実際の面接動画で聞いた言い方。
    expect(
      complete("入社後に挑戦したいことを伺いたいなと思うんですけれども"),
    ).toBe(true);
    expect(
      complete(
        "当社にご入社されたとして、キャリアプランをお持ちでいらっしゃるのかなと思うんですけれども",
      ),
    ).toBe(true);
    expect(
      complete(
        "当社に入社されたとして、キャリアプランをお持ちなのかなと思うんですけども",
      ),
    ).toBe(true);
    // 「〜いただけますか」の「か」が文字起こしで落ちたもの。
    expect(complete("当社に興味を持ったきっかけを教えていただけます")).toBe(
      true,
    );
    // 話題の手がかりがない「〜かなと思うんです」は質問にしない。
    expect(looksLikeInterviewQuestion("それでいいかなと思うんですけど")).toBe(
      false,
    );
  });

  it("does not take a speaker searching for words as a question", () => {
    // 実機で、回答中の自分の言葉が質問として拾われた文。
    expect(looksLikeInterviewQuestion("そうですね、趣味と言いますか、")).toBe(
      false,
    );
    expect(complete("そうですね、趣味と言いますか、")).toBe(false);
    expect(complete("強みといいますか")).toBe(false);
    expect(complete("やりがいというか。")).toBe(false);
    expect(complete("何て言うんですかね")).toBe(false);
    expect(isSubmittableTranscript("そうですね、趣味と言いますか、")).toBe(
      true,
    );
    // 続けて質問を言い切っていれば、質問として扱う。
    expect(
      complete("強みと言いますか、ご自身の得意なことを教えていただけますか。"),
    ).toBe(true);
    // 「と言いますと？」は深掘りの質問。
    expect(complete("と言いますと？")).toBe(true);
  });

  it("ignores backchannels and fillers after the question", () => {
    expect(
      complete("その経験の中で一番大変だったことは何ですかね、はい。"),
    ).toBe(true);
    expect(complete("志望動機を教えてください。うん。")).toBe(true);
    expect(looksLikeInterviewQuestion("そうなんですか。")).toBe(false);
    expect(looksLikeInterviewQuestion("ああ、そうですか。")).toBe(false);
    expect(looksLikeInterviewQuestion("なるほど、そうでしたか")).toBe(false);
    expect(looksLikeInterviewQuestion("へえ、本当ですか？")).toBe(false);
  });

  it("accepts short follow-up questions", () => {
    expect(isSubmittableTranscript("具体的には？")).toBe(true);
    expect(complete("具体的には？")).toBe(true);
    expect(complete("なぜですか")).toBe(true);
    expect(complete("例えば？")).toBe(true);
    expect(complete("それはどうしてですかね。")).toBe(true);
    expect(isShortFollowUpQuestion("具体的には？")).toBe(true);
    expect(isShortFollowUpQuestion("学生時代に力を入れたことは何ですか")).toBe(
      false,
    );
    // 短い断片は、これまでどおり質問として扱わない。
    expect(isSubmittableTranscript("はい")).toBe(false);
    expect(isSubmittableTranscript("えーっと")).toBe(false);
    expect(looksLikeInterviewQuestion("そうですか")).toBe(false);
  });

  it("extracts the question when it ends without ですか", () => {
    expect(
      extractLikelyInterviewQuestion(
        "ありがとうございます。では、その経験の中で一番大変だったことは何ですかね。",
      ),
    ).toBe("その経験の中で一番大変だったことは何ですかね。");
    expect(
      extractLikelyInterviewQuestion(
        "なるほど、そうなんですか。もう少し詳しく聞かせてもらえませんか。",
      ),
    ).toBe("もう少し詳しく聞かせてもらえませんか。");
  });

  it("fixes the common 志望 mishearing before され", () => {
    expect(
      normalizeTranscriptForSubmit("当社を死亡された理由は何でしょうか"),
    ).toBe("当社を志望された理由は何でしょうか");
  });

  describe("the utterance sent along with a question", () => {
    /** 発話から質問を切り出して、その質問に添える発話を作る。 */
    const heardFor = (utterance: string) => {
      const question = extractLikelyInterviewQuestion(utterance);
      return { question, heard: buildHeardContext(utterance, question) };
    };

    it("gives the whole sentence when the question was cut out of the middle of it", () => {
      // 実際の面接動画の文字起こし（句読点なし）。話題の「社会人と学生の違い」が質問から落ちる。
      const utterance =
        "はいありがとうございましたではですね〇〇さんは社会人と学生の違いってどういうところだと思いますか？";
      const { question, heard } = heardFor(utterance);
      expect(question).toBe("どういうところだと思いますか？");
      expect(heard).toBe(utterance);
    });

    it("gives the sentence before, when the question leans on it", () => {
      const { question, heard } = heardFor(
        "ありがとうございます。では、当社に入社されたら、どういうお仕事・内容を希望されていますか。その理由と合わせて教えてください。",
      );
      expect(question).toBe("その理由と合わせて教えてください。");
      expect(heard).toBe(
        "では、当社に入社されたら、どういうお仕事・内容を希望されていますか。その理由と合わせて教えてください。",
      );
    });

    it("keeps the condition that comes before the comma", () => {
      // 1 文しか無い発話として届くと、質問は読点のあとから切り出される。
      const utterance =
        "うん、ありがとうございます。じゃあもし同じ経験がもう一回できるとしたら、どう行動を変えたいなって思いますか？";
      const { question, heard } = heardFor(utterance);
      expect(question).toBe("どう行動を変えたいなって思いますか？");
      expect(heard).toBe(utterance);
    });

    it("gives nothing when only an acknowledgement comes before the question", () => {
      expect(
        heardFor("ありがとうございます。あなたの強みを教えてください。"),
      ).toEqual({ question: "あなたの強みを教えてください。", heard: "" });
      expect(
        heardFor("へえ、そうなんですね。では、志望動機を教えてください。")
          .heard,
      ).toBe("");
      expect(heardFor("あなたの強みを教えてください。").heard).toBe("");
    });

    it("leaves out what was said before the previous sentence", () => {
      const { question, heard } = heardFor(
        "学生時代に力を入れたことを教えてください。なるほど、塾講師をされていたんですね。その中で一番大変だったことは何ですか？",
      );
      expect(question).toBe("その中で一番大変だったことは何ですか？");
      // 済んだ質問（学生時代に力を入れたこと）は入れない。
      expect(heard).toBe(
        "なるほど、塾講師をされていたんですね。その中で一番大変だったことは何ですか？",
      );
    });

    it("limits the length, starting at a break, and always ends with the question", () => {
      const preamble =
        "当社は創業以来、お客様の資産をお預かりする仕事を続けてきました、".repeat(
          12,
        );
      const question = "これからの時代に当社はどう変わるべきだと思いますか？";
      const heard = buildHeardContext(`${preamble}${question}`, question);
      expect(heard.length).toBeLessThanOrEqual(heardContextMaxLength);
      expect(heard.endsWith(question)).toBe(true);
      // 読点の次（文節の頭）から始まる。
      expect(heard.startsWith("当社は創業以来")).toBe(true);
    });

    it("uses only the last utterance when utterances were joined for reading", () => {
      // 句読点の無い 2 つの発話。読みやすくまとめると 1 つの文になり、前の質問が混ざる。
      const first = {
        id: "u1",
        source: "remote" as const,
        text: "学生時代に一番力を入れたことを教えていただけますか",
        final: true,
        createdAt: 1_000,
      };
      const second = {
        id: "u2",
        source: "remote" as const,
        text: "はいありがとうございましたではですね〇〇さんは社会人と学生の違いってどういうところだと思いますか",
        final: true,
        createdAt: 21_000,
      };
      const [merged] = mergeTranscriptItemsForReading([first, second]);
      expect(merged.id).toBe("u1:u2");
      const question = "どういうところだと思いますか";
      // まとめた文から作ると、前の質問（学生時代に…）まで入ってしまう。
      expect(buildHeardContext(merged.text, question)).toContain("学生時代");
      // 最後の発話だけから作る。
      expect(heardContextFor(merged, [first, second], question)).toBe(
        second.text,
      );
      // まとめていない項目は、そのまま使う。
      expect(heardContextFor(second, [first, second], question)).toBe(
        second.text,
      );
    });

    it("adds earlier utterances only until the question fits", () => {
      // 前の質問、聞き取りの切れ端、いまの質問（文字起こしの出だしが前の切れ端に入った）。
      const items = [
        {
          id: "u1",
          source: "remote" as const,
          text: "他の業界や職種も受けていらっしゃるんですか？",
          final: true,
          createdAt: 1_000,
        },
        {
          id: "u2",
          source: "remote" as const,
          text: "ます",
          final: true,
          createdAt: 3_000,
        },
        {
          id: "u3",
          source: "remote" as const,
          text: "その中で選考が進んでいる会社は何社くらいあるんですかね。",
          final: true,
          createdAt: 18_000,
        },
      ];
      const [merged] = mergeTranscriptItemsForReading(items);
      expect(merged.id).toBe("u1:u2:u3");
      // 質問は、切れ端の「ます」から始まっている（最後の発話には収まらない）。
      const question =
        "ますその中で選考が進んでいる会社は何社くらいあるんですかね。";
      expect(merged.text.endsWith(question)).toBe(true);
      // まとめた文から作ると、前の質問が「1 つ前の文」として入る。
      expect(buildHeardContext(merged.text, question)).toContain("他の業界");
      // 切れ端までで質問が収まるので、前の質問は足さない（添えるものは無い）。
      expect(heardContextFor(merged, items, question)).toBe("");
    });

    it("joins the utterances a question spans, and falls back to the joined text", () => {
      const first = {
        id: "u1",
        source: "remote" as const,
        text: "では、学生時代に一番",
        final: true,
        createdAt: 1_000,
      };
      const second = {
        id: "u2",
        source: "remote" as const,
        text: "力を入れたことは何ですか？",
        final: true,
        createdAt: 4_000,
      };
      const [merged] = mergeTranscriptItemsForReading([first, second]);
      const question = extractLikelyInterviewQuestion(merged.text);
      expect(question).toBe("学生時代に一番力を入れたことは何ですか？");
      // 質問が最後の発話に収まっていない。2 つの発話をつないだ文から作る
      // （質問の前は「では、」だけなので、添えるものは無い）。
      expect(heardContextFor(merged, [first, second], question)).toBe("");
      // まとめる前の項目が見つからないときも、まとめた文から作る。
      expect(
        heardContextFor(
          { ...second, id: "x", text: `入社後の話です、${second.text}` },
          [],
          second.text,
        ),
      ).toBe(`入社後の話です、${second.text}`);
    });

    it("gives nothing when the question is not part of the text", () => {
      expect(
        buildHeardContext(
          "学生時代に力を入れたことを教えてください。",
          "志望動機を教えてください。",
        ),
      ).toBe("");
      expect(buildHeardContext("", "志望動機を教えてください。")).toBe("");
    });
  });
});
