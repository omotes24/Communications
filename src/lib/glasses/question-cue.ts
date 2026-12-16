/**
 * グラスをかけている本人が、質問の話題を口に出して言い直したのを見つける。
 *
 * 面接官の声がグラスにうまく届かず、質問を聞き取れないことがある。そのときは本人が
 * 「挫折、そうですね、」「そうですね、志望理由、」のように話題を言い直す。本人の声は
 * 口元のマイクで大きく拾えるので、確実に文字にできる。ここで見つけた話題から、回答案を
 * 作るための質問文を組み立てる。
 */

/** 話題として受け付ける長さ（文字数）。 */
const minTopicLength = 2;
const maxTopicLength = 24;
/** 「そうですね」がこの文字数より後ろにあるときは、言い直しとみなさない（話している途中の口ぐせ）。 */
const maxCueLeadLength = 20;
/** キーワードだけで質問として扱う発話の長さの上限（句読点を除いた文字数）。 */
const maxKeywordUtteranceLength = 12;
/** キーワードだけの発話で、決まった話題の語が占める割合の下限。 */
const minKeywordShareOfUtterance = 0.5;

/**
 * 「そうですね」。発話の頭の「そ」が前の区切りに回ったもの（うですね）も受け付ける。
 * 文字起こしが「ね」を落とした「そうです。」も受け付ける（実際に「そうですね、得られた
 * もの」が「そうです。」「得られたもの」の 2 つの区切りになった）。
 */
const souDesuNePattern =
  /(?:そうですね(?:ぇ|え)?|そうですよね|そうでございますね|そうです(?=[、。？?！!]|$))/g;
const souDesuNeTest =
  /(?:そうですね|そうですよね|そうでございますね|そうです(?:[、。？?！!]|$))/;
const clippedSouDesuNePattern = /^う(?:ですね|ですよね)/;

const delimiterPattern = /[、。？?！!]/;
/** 話題のあとに続く言い方。ここで話題が終わる。 */
const topicEndPhrases = [
  "ということですね",
  "ということで",
  "と言いますか",
  "といいますか",
  "と申しますか",
  "っていうと",
  "というと",
  "といいますと",
  "について",
  "に関して",
  "でしょうか",
  "ですかね",
  "ですよね",
  "ですね",
  "ですか",
];

/** 話題の後ろに付いていたら外す言い方。 */
const trailingTopicPattern =
  /(?:っていうのは|というのは|っていうのが|って|とは|は|について|に関して|と言いますか|といいますか|と申しますか|というと|っていうと|ですかね|ですよね|ですね|ですか|でしょうか|です)$/;
/**
 * 話題の前に付いていたら外す言い方（つなぎの言葉）。「あ」「あの」などは言葉の頭にもなる
 * （「あなたらしさ」「あの時の経験」）ので、区切りが続くときだけ外す。
 */
const leadingFillerPattern =
  /^(?:(?:えー|えーと|えっと|あのー|うーん)[、。]*|(?:はい|ええ|うん|あの|あっ|あ|まあ|まぁ)(?:[、。]+|$))+/;
/**
 * 答えの言い出しと同じ形の話題の終わり方。助詞で続く（「趣味は、」「志望動機が」）、
 * 言い切る（「ゲーム開発です。」）、言葉を探す（「趣味と言いますか、」）。質問を出した
 * ばかりのとき（strict）は、この形を言い直しとみなさない（「そうですね。趣味と言いますか、
 * 私は…」は、職種の質問への答えだった）。
 */
const answerLikeEndingPattern =
  /(?:は|が|を|で|に|って|というのは|っていうのは|です|と言いますか|といいますか|と申しますか|というと|っていうと|ということで)$/;
/**
 * strict のとき、「そうですね」のあとの話題に続いてよいもの（区切りか「ですね」「ですか」）。
 * 「転勤について、」も言い直し（「転勤については、」は答えの始まり）。
 */
const strictFollowPattern =
  /^(?:について|に関して)?(?:[、。？?！!]|ですね|ですか|ですよね|でしょうか|$)/;
/** 話題ではなく、文の途中で切れた形（「こと」で終わる話題は受け付ける）。 */
const unfinishedEndingPattern =
  /(?:ます|ました|ません|です|でした|だった|した|ている|てる|ない|たい|て|が|も|を|に|で|(?<!こ)と|から|けど|けれど|けれども|ので|のに|ば|し|おり|あり|なり)$/;

/**
 * 決まった話題（topicQuestions）以外を話題として受け付けるときの、名詞らしい終わり方。
 * 「難しいですね、そうですね」の「難しい」のような言い方を話題と取り違えないため。
 */
const nounLikeEndingPattern =
  /(?:[\p{Script=Han}\p{Script=Katakana}ー0-9A-Za-zＡ-Ｚａ-ｚ０-９]|こと|もの|み|か|さ|がい|ところ|とき|かた|違い|思い|想い|狙い|願い|出会い|振る舞い)$/u;
/** 話題のあとに残っていても「言い終わった」とみなす言い方。 */
const closingPattern =
  /^(?:[、。？?！!]|ですね|ですか|ですかね|ですよね|でしょうか|と言いますか|といいますか|と申しますか|というと|っていうと|について|に関して|ということで|えー|えっと|あの|まあ|はい)*$/;

/** これだけでは話題にならない言葉。 */
const nonTopicWords = new Set([
  "はい",
  "ええ",
  "うん",
  "うーん",
  "えー",
  "えっと",
  "えーと",
  "あの",
  "あのー",
  "まあ",
  "まぁ",
  "なんか",
  "やっぱり",
  "やはり",
  "確かに",
  "本当に",
  "ほんとに",
  "ちょっと",
  "少し",
  "まず",
  "正直",
  "実は",
  "基本的に",
  "個人的に",
  "特に",
  "改めて",
  "そう",
  "それ",
  "これ",
  "あれ",
  "そこ",
  "ここ",
  "今",
  "今回",
  "私",
  "僕",
  "自分",
  "私自身",
  "自分自身",
  "僕自身",
  "結論",
  "結論から",
  "一言で",
  "簡単に",
  "大きく",
  "一つ",
  "二つ",
  "三つ",
  "1つ",
  "2つ",
  "3つ",
  "一つ目",
  "二つ目",
  "三つ目",
  "1つ目",
  "2つ目",
  "3つ目",
  "最初",
  "次",
  "最後",
  "具体的",
  "なるほど",
  "了解です",
  "承知しました",
  "かしこまりました",
]);
/**
 * 自分のことから始まる言い方（「私の強みは」）は、質問の言い直しではなく答えの始まり。
 * 読み上げや答えの途中で区切れた「私の強みは、」を、質問と取り違えないため。
 */
const firstPersonPattern = /^(?:私|僕|自分|わたし|わたくし|ぼく)/;
const politePhrasePattern =
  /(?:ありがとう|お願い|失礼|すみません|申し訳|よろしく)/;

/** 面接でよく聞かれる話題と、その話題の質問。先に並べたものほど優先する。 */
const topicQuestions: Array<{ keywords: string[]; question: string }> = [
  { keywords: ["自己紹介"], question: "自己紹介をお願いします。" },
  { keywords: ["自己PR", "自己ＰＲ"], question: "自己PRをお願いします。" },
  {
    keywords: ["逆質問", "質問", "聞きたいこと"],
    question: "最後に何か質問はありますか。",
  },
  {
    keywords: ["同業他社", "他社ではなく"],
    question: "同業他社がある中で、当社に魅力を感じる理由を教えてください。",
  },
  {
    keywords: ["当社", "御社", "弊社", "貴社"],
    question: "なぜ当社を志望するのですか。",
  },
  { keywords: ["業界"], question: "なぜこの業界を志望するのですか。" },
  { keywords: ["職種"], question: "なぜこの職種を希望するのですか。" },
  {
    keywords: ["志望理由", "志望動機"],
    question: "志望理由を教えてください。",
  },
  {
    keywords: [
      "ガクチカ",
      "学生時代",
      "頑張ったこと",
      "がんばったこと",
      "力を入れたこと",
    ],
    question: "学生時代に最も力を入れたことを教えてください。",
  },
  {
    keywords: ["挫折"],
    question: "これまでの挫折経験と、それをどう乗り越えたかを教えてください。",
  },
  {
    keywords: ["失敗"],
    question: "これまでの失敗経験と、そこから学んだことを教えてください。",
  },
  {
    keywords: ["成功体験", "成功", "成し遂げ"],
    question: "これまでの成功体験を教えてください。",
  },
  {
    keywords: ["困難", "苦労", "大変"],
    question: "困難を乗り越えた経験を教えてください。",
  },
  { keywords: ["乗り越え"], question: "それをどのように乗り越えましたか。" },
  { keywords: ["強み", "長所"], question: "あなたの強みは何ですか。" },
  { keywords: ["弱み", "短所"], question: "あなたの弱みは何ですか。" },
  {
    keywords: ["ギャップ"],
    question: "自分の認識と周りからの見え方に、ギャップはありますか。",
  },
  {
    keywords: ["周り", "周囲", "人から", "どんな人", "どういう人"],
    question: "周りからはどんな人だと言われることが多いですか。",
  },
  { keywords: ["性格"], question: "あなたの性格を教えてください。" },
  {
    keywords: ["価値観", "大切にしている"],
    question: "大切にしている価値観を教えてください。",
  },
  {
    keywords: [
      "就活の軸",
      "就職活動の軸",
      "軸",
      "会社選び",
      "企業選び",
      "譲れない",
    ],
    question: "就職活動の軸を教えてください。",
  },
  { keywords: ["ニュース"], question: "最近気になったニュースは何ですか。" },
  {
    keywords: ["仕事内容", "仕事の内容", "やりたい仕事", "部署", "配属"],
    question: "入社後、どのような仕事を希望しますか。",
  },
  {
    keywords: ["貢献", "変革"],
    question: "入社後、当社にどのように貢献したいですか。",
  },
  { keywords: ["将来の夢", "夢"], question: "将来の夢を教えてください。" },
  {
    keywords: [
      "入社後",
      "挑戦",
      "キャリア",
      "将来",
      "5年後",
      "10年後",
      "五年後",
      "十年後",
    ],
    question: "入社後に挑戦したいことと、将来のキャリアを教えてください。",
  },
  {
    keywords: ["趣味", "特技"],
    question: "趣味や特技について教えてください。",
  },
  {
    keywords: ["研究", "ゼミ", "卒論", "卒業論文"],
    question: "研究の内容について教えてください。",
  },
  {
    keywords: ["学業", "専攻", "勉強"],
    question: "大学ではどのようなことを勉強していますか。",
  },
  {
    keywords: ["サークル", "部活"],
    question: "サークルや部活動での経験を教えてください。",
  },
  {
    keywords: ["アルバイト", "バイト"],
    question: "アルバイトでの経験を教えてください。",
  },
  {
    keywords: ["チーム", "リーダー"],
    question: "チームで取り組んだ経験と、そこでの役割を教えてください。",
  },
  {
    keywords: ["他社", "選考", "何社", "エントリー", "応募"],
    question: "他社の選考状況を教えてください。",
  },
  { keywords: ["目標"], question: "そのときの目標を教えてください。" },
  { keywords: ["取り組み"], question: "どのように取り組みましたか。" },
  {
    keywords: ["成果", "結果"],
    question: "その結果と、得られたものを教えてください。",
  },
  {
    keywords: ["点数", "何点"],
    question: "その経験は100点中何点ですか。理由も教えてください。",
  },
  {
    keywords: ["社会人と学生", "学生と社会人", "社会人"],
    question: "社会人と学生の違いは何だと思いますか。",
  },
  {
    keywords: ["大切なこと", "働く上で", "働くうえで"],
    question: "仕事をするうえで、何が一番大切だと思いますか。",
  },
  {
    keywords: ["休日", "休み", "過ごし方", "プライベート"],
    question: "休日はどのように過ごしていますか。",
  },
  {
    keywords: ["きっかけ"],
    question: "興味を持ったきっかけを教えてください。",
  },
  {
    keywords: ["ホームページ", "印象"],
    question: "当社について、印象に残ったことを教えてください。",
  },
  {
    keywords: ["モチベーション", "やりがい"],
    question: "どんなときにやりがいやモチベーションを感じますか。",
  },
  {
    keywords: ["ストレス"],
    question: "ストレスを感じたとき、どのように対処していますか。",
  },
  {
    keywords: ["尊敬"],
    question: "尊敬する人と、その理由を教えてください。",
  },
];

export type QuestionCue = {
  /** 本人が口にした話題（「挫折」「志望理由」など）。 */
  topic: string;
  /**
   * 話題を見つけた元の言い方（「そうですね」を含む）。読み上げている回答案に同じ言い方が
   * 書いてあれば、言い直しではなく読み上げとみなすのに使う。
   */
  phrase: string;
  kind: "sou-desu-ne" | "keyword";
  /**
   * 「そうですね」のあとに話題を言った（「そうですね、志望理由」）。答えを読み始めるときの
   * 「そうですね、大学2年の夏、…」と同じ形なので、回答案の読み上げかどうかを話題で比べる。
   */
  markerFirst: boolean;
};

/** 照合用に、空白を除き、句読点の書き方をそろえる。 */
export function normalizeCueText(text: string): string {
  return text
    .replace(/[\s　]+/g, "")
    .replace(/[，,]/g, "、")
    .replace(/[．]/g, "。")
    .replace(/[…‥]+/g, "、");
}

/** 句読点を除いた形（回答案の文と照らし合わせるとき用）。 */
export function stripCuePunctuation(text: string): string {
  return normalizeCueText(text).replace(/[、。？?！!「」『』（）()・]/g, "");
}

function cleanTopic(raw: string): string {
  let topic = raw.replace(leadingFillerPattern, "");
  // 後ろの言い方は重なることがある（「志望理由ですね」「趣味っていうのは」）。
  for (let index = 0; index < 3; index += 1) {
    const next = topic.replace(trailingTopicPattern, "");
    if (next === topic) {
      break;
    }
    topic = next;
  }
  return topic.replace(/^[、。]+|[、。]+$/g, "");
}

function isTopic(topic: string): boolean {
  // 1 文字でも、決まった話題の語（夢、軸）なら受け付ける。
  const shortKeyword =
    topic.length > 0 &&
    topicQuestions.some((entry) => entry.keywords.includes(topic));
  if (
    (topic.length < minTopicLength && !shortKeyword) ||
    topic.length > maxTopicLength
  ) {
    return false;
  }
  if (delimiterPattern.test(topic) || souDesuNeTest.test(topic)) {
    return false;
  }
  if (
    nonTopicWords.has(topic) ||
    politePhrasePattern.test(topic) ||
    firstPersonPattern.test(topic)
  ) {
    return false;
  }
  // 「か」で終わる問いの形（どう行動を変えたいか）は話題として受け付ける。
  return /か$/.test(topic) || !unfinishedEndingPattern.test(topic);
}

function findTopicEnd(text: string): number {
  let end = text.search(delimiterPattern);
  for (const phrase of topicEndPhrases) {
    const index = text.indexOf(phrase);
    if (index > 0 && (end < 0 || index < end)) {
      end = index;
    }
  }
  return end;
}

function findTopicQuestion(topic: string): string | null {
  const entry = topicQuestions.find((candidate) =>
    candidate.keywords.some((keyword) => topic.includes(keyword)),
  );
  return entry?.question ?? null;
}

/** 話題に含まれる決まった話題の語のうち、いちばん長いもの。 */
function longestTopicKeyword(topic: string): string {
  let longest = "";
  for (const entry of topicQuestions) {
    for (const keyword of entry.keywords) {
      if (keyword.length > longest.length && topic.includes(keyword)) {
        longest = keyword;
      }
    }
  }
  return longest;
}

/** 決まった話題か、名詞らしい終わり方の話題か。 */
function isAcceptableTopic(topic: string): boolean {
  return (
    isTopic(topic) &&
    (findTopicQuestion(topic) !== null || nounLikeEndingPattern.test(topic))
  );
}

/** 「そうですね」の前にある話題（「挫折、そうですね」「志望理由ですね、そうですね」）。 */
function topicBefore(text: string, strict: boolean): string | null {
  const segments = text.split(delimiterPattern).filter((segment) => segment);
  // 直前のつなぎの言葉（えー、あの）は飛ばす。
  for (let tries = 0; tries < 3 && segments.length > 0; tries += 1) {
    const raw = segments.pop() ?? "";
    let topic = cleanTopic(raw);
    if (!topic || nonTopicWords.has(topic)) {
      continue;
    }
    if (strict && answerLikeEndingPattern.test(raw)) {
      return null;
    }
    // 「目標と、前提」のように並べた話題や、「もう一回できたら、どう変えるか」のように
    // 条件を付けた話題は、ひとつにまとめる。
    const previous = segments.at(-1);
    if (
      previous &&
      /(?:[とや]|たら|れば|なら|ても|として|としたら|とすると)$/.test(
        previous,
      ) &&
      previous.length + topic.length <= maxTopicLength
    ) {
      topic = `${cleanTopic(previous)}${topic}`;
    }
    return isAcceptableTopic(topic) ? topic : null;
  }
  return null;
}

/**
 * 「そうですね」のあとの話題（「そうですね、志望理由、」）。決まった話題でないときは、
 * 言い直しのあとで区切れている（話題のあとに続けて話していない）ものだけを受け付ける。
 * 「そうですね、私の場合は、…」のような答え始めの口ぐせを取り違えないため。
 */
function topicAfter(
  text: string,
  final: boolean,
  strict: boolean,
): string | null {
  const body = text.replace(/^[、。]+/, "").replace(leadingFillerPattern, "");
  const end = findTopicEnd(body);
  if (end < 0 && !final) {
    // まだ言い終わっていない。続きが届くのを待つ。
    return null;
  }
  const raw = end < 0 ? body : body.slice(0, end);
  let tail = end < 0 ? "" : body.slice(end);
  if (
    strict &&
    (answerLikeEndingPattern.test(raw) || !strictFollowPattern.test(tail))
  ) {
    return null;
  }
  let topic = cleanTopic(raw);
  if (!isAcceptableTopic(topic)) {
    // 話題の途中に読点が入ることがある（「もう一回できたら、どう変えるか。」）。読点までで
    // 話題にならなければ、次の区切りまでつなげて見る。
    if (!tail.startsWith("、")) {
      return null;
    }
    const rest = tail.slice(1);
    const next = findTopicEnd(rest);
    if (next < 0 && !final) {
      return null;
    }
    const joined = `${raw}${next < 0 ? rest : rest.slice(0, next)}`;
    tail = next < 0 ? "" : rest.slice(next);
    if (
      strict &&
      (answerLikeEndingPattern.test(joined) || !strictFollowPattern.test(tail))
    ) {
      return null;
    }
    topic = cleanTopic(joined);
    if (!isAcceptableTopic(topic)) {
      return null;
    }
  }
  if (findTopicQuestion(topic) !== null) {
    return topic;
  }
  return final && closingPattern.test(tail) ? topic : null;
}

/**
 * 本人の発話から、質問の話題を言い直したところを探す。
 * final が false のときは、文字起こしの途中（まだ話している）として扱い、話題の終わりが
 * 見えるまでは返さない。strict のときは、助詞で続く話題（答え始めと同じ形）を受け付けない。
 */
export function findQuestionCue(
  text: string,
  options: { final: boolean; strict?: boolean },
): QuestionCue | null {
  const strict = options.strict ?? false;
  const normalized = normalizeCueText(text);
  if (!normalized) {
    return null;
  }

  const markers: Array<{ start: number; end: number }> = [];
  const clipped = clippedSouDesuNePattern.exec(normalized);
  if (clipped) {
    markers.push({ start: 0, end: clipped[0].length });
  }
  for (const match of normalized.matchAll(souDesuNePattern)) {
    const start = match.index ?? 0;
    if (
      !markers.some((marker) => marker.start <= start && start < marker.end)
    ) {
      markers.push({ start, end: start + match[0].length });
    }
  }

  for (const [index, marker] of markers.entries()) {
    if (marker.start > maxCueLeadLength) {
      break;
    }
    // ひとつ前の「そうですね」より前は見ない（「…組そうですね。そうですね」の「組そう」を
    // 話題と取り違えないため）。
    const from = index > 0 ? markers[index - 1].end : 0;
    const before = topicBefore(normalized.slice(from, marker.start), strict);
    if (before) {
      return {
        topic: before,
        phrase: normalized.slice(0, marker.end),
        kind: "sou-desu-ne",
        markerFirst: false,
      };
    }
    const rest = normalized.slice(marker.end);
    const after = topicAfter(rest, options.final, strict);
    if (after) {
      // 読点をはさんでつなげた話題は、元の言い方の中にそのままは見つからない。
      const index = rest.indexOf(after);
      return {
        topic: after,
        phrase:
          index < 0
            ? normalized.slice(marker.start)
            : normalized.slice(marker.start, marker.end + index + after.length),
        kind: "sou-desu-ne",
        markerFirst: true,
      };
    }
  }

  // キーワードだけ（「挫折。」「強みですね」）。発話のほとんどが決まった話題の語のときに
  // 限る（答えの途中で区切れた「周囲を巻き込みながら」を、周りの評価の質問と取り違えない）。
  if (options.final && markers.length === 0) {
    const bare = normalized.replace(/[、。？?！!]/g, "");
    if (
      bare.length <= maxKeywordUtteranceLength &&
      !(strict && answerLikeEndingPattern.test(bare))
    ) {
      const topic = cleanTopic(bare);
      if (
        isTopic(topic) &&
        longestTopicKeyword(topic).length / topic.length >=
          minKeywordShareOfUtterance
      ) {
        return { topic, phrase: bare, kind: "keyword", markerFirst: false };
      }
    }
  }
  return null;
}

/** 漢字・カタカナ・英数字だけを取り出す（助詞の一致で似ていると判断しないため）。 */
function contentCharacters(text: string): Set<string> {
  const content = normalizeCueText(text).match(
    /[\p{Script=Han}\p{Script=Katakana}ー0-9A-Za-zＡ-Ｚａ-ｚ０-９]/gu,
  );
  return new Set(content ?? []);
}

/** 話題の内容語（漢字・カタカナ・英数字）のうち、text にも出てくる割合（0..1）。 */
export function topicOverlap(topic: string, text: string): number {
  let topicChars = contentCharacters(topic);
  let target: Set<string> | string = contentCharacters(text);
  if (topicChars.size === 0) {
    // ひらがなだけの話題は、ひらがなも含めて比べる。
    topicChars = new Set(stripCuePunctuation(topic));
    target = stripCuePunctuation(text);
  }
  if (topicChars.size === 0) {
    return 0;
  }
  let hit = 0;
  for (const char of topicChars) {
    if (typeof target === "string" ? target.includes(char) : target.has(char)) {
      hit += 1;
    }
  }
  return hit / topicChars.size;
}

/**
 * 話題の 2 文字ずつの並びのうち、text にも同じ並びで出てくる割合（0..1）。読み上げている
 * 回答案に、話題がほぼそのまま書いてあるかを見る（文字の集まりで比べる topicOverlap より厳しい）。
 */
export function textCoverage(topic: string, text: string): number {
  const source = stripCuePunctuation(topic);
  const target = stripCuePunctuation(text);
  if (!source || !target) {
    return 0;
  }
  if (source.length === 1) {
    return target.includes(source) ? 1 : 0;
  }
  let hit = 0;
  for (let index = 0; index < source.length - 1; index += 1) {
    if (target.includes(source.slice(index, index + 2))) {
      hit += 1;
    }
  }
  return hit / (source.length - 1);
}

/** 発話の頭の「そうですね」（前につなぎの言葉があってもよい）と、そのあとの区切り。 */
const leadingMarkerPattern =
  /^(?:(?:はい|ええ|うん|うーん|えー|えーと|えっと|あの|あのー|あっ|あ|まあ|まぁ)[、。]*)*(?:そうですね(?:ぇ|え)?|そうですよね|そうでございますね|そうです(?=[、。？?！!]|$)|う(?:ですね|ですよね))[、。？?！!]*/;

/**
 * 発話の頭の「そうですね」を外す。言い直し（「挫折」）のすぐあとに届いた「そうですね、…」は
 * その言い直しの続きなので、続く答え（「そうですね、現場の課題の…」）を別の話題の言い直しと
 * 取り違えないために使う。頭に「そうですね」がなければ、そのまま返す。
 */
export function stripLeadingCueMarker(text: string): string {
  const normalized = normalizeCueText(text);
  const match = leadingMarkerPattern.exec(normalized);
  return match ? normalized.slice(match[0].length) : text;
}

/** 言い直しを探すのに使う、確定した 1 つの発話。 */
export type CueUtterance = {
  id: string;
  text: string;
  createdAt: number;
  /** グラスをかけている本人の発話か（話者の判定がないときは、すべて本人とみなす）。 */
  own: boolean;
};

/** 本人の言い直し（「挫折、そうですね」）を探す、直近の発話の時間。 */
export const cueWindowMs = 8_000;
/** 言い直しのすぐあとの「そうですね」を、その言い直しの続き（「挫折、そうですね」）とみなす時間。 */
const cueTailMs = 4_000;
/** 面接官が話したとみなす相手側の発話の長さ。これより短いもの（「ですね」）は相づちや声のもれ。 */
const minOtherSpeechLength = 5;
/** 相手側の発話が本人の声のもれかどうかを、前後のこの時間の本人の発話と比べて見る。 */
const echoWindowMs = 6_000;
/** 1 つの言い直しとしてつなげて見る、本人の発話の数（「目標と前提。」「そうですね。」）。 */
const maxCueUtterances = 2;

/**
 * 言い直しを探す本人の発話を選ぶ。面接官が最後に話したあとの、直近の本人の発話に限る。
 * 本人の声が相手側にもれた短い発話（「ですね」）は、面接官の発話とみなさない（「そうですね。」
 * 「得られたもの」の間に入って、言い直しが 2 つに分かれた）。使った言い直しのすぐあとの
 * 「そうですね」は外す（consumed は、それだけで中身のなかった発話）。followsCue は、いちばん
 * 新しい本人の発話が使った言い直しで、まだ続きが届くかもしれないこと。
 */
export function pickCueUtterances(
  utterances: CueUtterance[],
  options: { now: number; usedIds: ReadonlySet<string> },
): {
  utterances: Array<{ id: string; text: string }>;
  consumed: string[];
  followsCue: boolean;
} {
  const sorted = [...utterances].sort(
    (left, right) => left.createdAt - right.createdAt,
  );
  const own = sorted.filter((utterance) => utterance.own);
  let lastOtherAt = 0;
  for (const utterance of sorted) {
    if (utterance.own) {
      continue;
    }
    const heard = stripCuePunctuation(utterance.text);
    if (heard.length < minOtherSpeechLength) {
      continue;
    }
    const nearbyOwn = own
      .filter(
        (item) =>
          Math.abs(item.createdAt - utterance.createdAt) <= echoWindowMs,
      )
      .map((item) => stripCuePunctuation(item.text))
      .join("");
    if (nearbyOwn.includes(heard)) {
      continue;
    }
    lastOtherAt = Math.max(lastOtherAt, utterance.createdAt);
  }
  const followsUsedCue = (index: number) => {
    const previous = own[index - 1];
    return (
      previous !== undefined &&
      options.usedIds.has(previous.id) &&
      own[index].createdAt - previous.createdAt <= cueTailMs
    );
  };
  const candidates = own
    .map((utterance, index) => ({ utterance, index }))
    .filter(
      ({ utterance }) =>
        utterance.createdAt > lastOtherAt &&
        options.now - utterance.createdAt < cueWindowMs &&
        !options.usedIds.has(utterance.id),
    )
    .slice(-maxCueUtterances);
  const picked: Array<{ id: string; text: string }> = [];
  const consumed: string[] = [];
  for (const { utterance, index } of candidates) {
    const text = followsUsedCue(index)
      ? stripLeadingCueMarker(utterance.text)
      : utterance.text;
    if (!stripCuePunctuation(text)) {
      consumed.push(utterance.id);
      continue;
    }
    picked.push({ id: utterance.id, text });
  }
  const latest = own.at(-1);
  const followsCue =
    latest !== undefined &&
    (options.usedIds.has(latest.id) || consumed.includes(latest.id)) &&
    options.now - latest.createdAt <= cueTailMs;
  return { utterances: picked, consumed, followsCue };
}

/** 直前に聞き取れた面接官の発話がこの割合以上で話題と重なれば、その発話を質問に使う。 */
const remoteQuestionOverlap = 0.6;

/**
 * 話題から、回答案を作るための質問文を組み立てる。直前に聞き取れた面接官の発話が話題と
 * 合っていればそれを使い、なければ定番の質問、それもなければ話題をそのまま問いにする。
 */
export function buildCueQuestion(topic: string, recentRemoteText = ""): string {
  const remote = recentRemoteText.trim();
  if (remote && topicOverlap(topic, remote) >= remoteQuestionOverlap) {
    return remote;
  }
  return findTopicQuestion(topic) ?? `「${topic}」について教えてください。`;
}
