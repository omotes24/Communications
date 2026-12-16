export const remoteTranscriptAutoSubmitDelayMs = 2200;
export const remoteTranscriptQuestionCueDelayMs = 1400;
export const remoteTranscriptMinimumAutoSubmitGapMs = 1500;
export const remoteTranscriptDuplicateWindowMs = 60_000;

const minimumTranscriptLength = 8;
const maximumQuestionCandidateLength = 180;
const trailingQuestionContextLength = 28;
const nestedQuestionCueDistance = 14;
const localQuestionIntroLookbackLength = 14;
const minimumContainedFingerprintLength = 8;
const minimumSimilarFingerprintLength = 18;
const minimumSharedSuffixFingerprintLength = 12;
// 末尾が同じでも、どの質問にも付く丁寧な結び（「〜いただいてもよろしいですか」）だけが
// 同じなら別の質問。結びを除いて、これだけの文字が同じときに同じ質問とみなす。
const minimumSharedSuffixContentLength = 5;
const politeQuestionEndingPattern =
  /(?:(?:て|で)?(?:いただ|頂)(?:いても|けても)?(?:よろしい|宜しい)(?:です|でしょう)か|(?:て|で)?(?:いただ|頂)けます(?:でしょう)?か|(?:て|で)?(?:ください|くださいますか|もらえますか)|でしょうか|ですかね|ですか|ますか)$/;
const fingerprintSimilarityThreshold = 0.84;
// 質問の言い方は「〜ですか？」に限らない。疑問符が付かない文字起こしも多いので、
// 文末の形そのもので判定する。
//   丁寧体: ですか / ますか / でしたか / ましたか / でしょうか
//   否定疑問: ませんか / ませんでしたか
//   言い切らない形: ですかね / でしょうかね / ますかね（後ろに ね・な が付く）
//   普通体: だろうか / かしら
const questionEndingSource =
  "(?:(?:です|ます|でした|ました|ません|ませんでした|でしょう|だろう)か|かしら)";
const questionEndingTailSource = "(?:ね|ねえ|ねぇ|な|なあ|なぁ)?";
const sentenceEndSource = "[。.!！?？\\s]*$";
const directQuestionPatterns = [/[?？]/, new RegExp(questionEndingSource)];
const completeQuestionEndPatterns = [
  /[?？]\s*$/,
  new RegExp(
    `${questionEndingSource}${questionEndingTailSource}${sentenceEndSource}`,
  ),
  // 依頼の形（〜してください、〜していただけますか は上の ますか に含まれる）。
  new RegExp(
    `(?:教えて|聞かせて|話して|説明して|述べて|挙げて|推定して|見積もって|考えて|答えて|紹介して|伝えて|語って|お話し|お聞かせ|お答え|お教え|ご説明|ご紹介|ご回答)(?:みて|いただいて|もらって)?(?:ください|下さい)(?:ね|ませ)?${sentenceEndSource}`,
  ),
  new RegExp(
    `(?:お願いします|お願いいたします|お願い致します|お願いしたいです|お願いできれば(?:と思います)?)${sentenceEndSource}`,
  ),
  // 遠回しな依頼（〜を伺いたいんですが、〜を教えてほしいです、〜いただければと思います）。
  new RegExp(
    `(?:ほしい|欲しい|もらいたい|いただきたい|頂きたい|伺いたい|お伺いしたい|お聞きしたい|聞きたい|知りたい|お尋ねしたい)(?:です|んです|のです|(?:な|なぁ|なあ)?(?:と|って)(?:思います|思うんです|思うのです|思っています|思っております|思いまして))?(?:が|けど|けども|けれど|けれども)?${sentenceEndSource}`,
  ),
  // 相手の考えを推し量る問いかけ（〜をお持ちなのかなと思うんですけれども）。
  new RegExp(
    `(?:のかな|かな)(?:ぁ|あ)?(?:と|って)(?:思います|思うんです|思うのです|思っています|思いまして)(?:が|けど|けども|けれど|けれども)?${sentenceEndSource}`,
  ),
  // 依頼の「〜いただけますか」の「か」が文字起こしで落ちたもの（教えていただけます）。
  new RegExp(
    `(?:教えて|聞かせて|話して|お話し|お聞かせ|ご説明|ご紹介|説明して|紹介して)(?:いただけ|頂け|もらえ)ます${sentenceEndSource}`,
  ),
  new RegExp(
    `(?:いただけれ|頂けれ|もらえれ)ば(?:と思います|幸いです|助かります|嬉しいです|うれしいです)?${sentenceEndSource}`,
  ),
];
// 「のか」「かな」「でしょう」で終わる問いかけ（どんな役割が多いのかな、いかがでしょう）。
// 言い切りの文も同じ形で終わるので、疑問詞と一緒に出たときだけ質問として扱う。
const softQuestionEndPattern = new RegExp(
  `(?:のか${questionEndingTailSource}|かな(?:あ|ぁ)?|(?:でしょう|だろう)(?:ね|な)?)${sentenceEndSource}`,
);
const interrogativePatterns = [
  /(?:なぜ|どうして|どのよう|どんな|何を|何が|何で|どう(?![ぞもせ])|なに)/,
  /(?:いかが|どちら|どれ|どのくらい|どこ|いつ(?![もか])|誰|だれ|いくつ|いくら|何(?:です|でしょ|だ|か|に|と|の))/,
];
const askVerbPatterns = [
  /(?:教えて|聞かせて|話して|説明して|伺っても|お聞かせ|お話し|お伺い|述べて|挙げて|推定して|推定してみて|見積もって|考えて|答えて|紹介して|伝えて|語って|お答え|お教え|ご説明|ご紹介|ご回答)/,
  /(?:伺いたい|お聞きしたい|聞きたい|知りたい|お尋ねしたい)/,
  /(?:お願いします|お願いいたします|お願い致します|お願いしたい|お願いできれば)/,
];
const reasoningCuePatterns = [
  /(?:なぜ|どうして|どのよう|どんな|何を|何が|何で|理由|きっかけ|どう|なに)/,
  /(?:いかが|どちら|どれ|どのくらい|いくつ|いくら)/,
  /(?:比べて|比較して|選ばれた|選んだ|志望|応募|入社|貢献|活かせる|活かしたい|生きる|活きる)/,
];
// 文末のあとに付く相づちやつなぎ（〜ですかね、はい。／〜教えてください。うん。）。
// 質問が言い終わっているかを見るときは、これを外してから文末を調べる。
const trailingFillerPattern =
  /(?:[、,。.!！\s]*(?:はい|ええ|うん|えー|えーと|えっと|あの|まあ|どうぞ))+[。.!！\s]*$/;
// 相づちとしての「そうですか」などは、形は質問でも答えを求めていない。
const backchannelPattern =
  /^(?:(?:あ|ああ|あー|へえ|へぇ|へー|ふーん|ほう|なるほど)[、,。\s]*)*(?:そう(?:なん)?(?:です|でした)か(?:ね)?|そうだったんですか|本当ですか|ほんとう?ですか|なるほど(?:です)?ね?)[。.!！?？\s]*$/;
// 言葉を探すときの「〜と言いますか」「〜というか」は、形は質問でも問いかけではない
// （例: そうですね、趣味と言いますか、…）。文末がこの形なら質問として扱わない。
const hedgeEndingPattern =
  /(?:と|って|て)(?:言|い|申)(?:いますか|いましょうか|うんですか|うのですか|うか)(?:ね|な)?[、,。.!！?？\s]*$/;
// 短い深掘り（具体的には？／なぜですか／例えば？）。文字数は足りなくても質問として扱う。
const shortFollowUpPattern =
  /^(?:(?:で|それで|じゃあ|では|ちなみに)[、,\s]*)?(?:それは|それって|その|具体的には|例えば|たとえば|他には|ほかには|というと|と言いますと|というのは|なぜ|どうして|なんで|どう|どんな|何|誰|いつ|どこ|どれ|どちら|いくら|いくつ)[^。！？?？]{0,10}(?:[?？]+|(?:です|ます|でした|ました|でしょう)か(?:ね)?[。.!！?？]*)$/;
const topicCuePatterns = [
  /(?:自己紹介|自己PR|自己ピーアール|志望動機|ガクチカ|学生時代|経験|実績|強み|弱み|長所|短所)/,
  /(?:挫折|苦労|研究|リーダー|チーム|困難|失敗|成功|学んだこと|取り組み|課題|工夫|役割|成果)/,
  /(?:あなた|ご自身|自身|キャリア|将来|価値観|人材|職種|職|コース|当社|弊社)/,
  /(?:フェルミ|推定|概算|見積もり|見積り|市場規模|売上|人数|個数|店舗数|台数|本数|確率)/,
];
const questionStartPatterns = [
  /(?:他社|競合|同業)[^。！？?？]{0,40}(?:比べて|比較して)/g,
  /(?:その経験|この経験|その強み|この強み|その弱み|この弱み)[^。！？?？]{0,40}(?:どう|活かせる|教えて)/g,
  /(?:日本|国内|世界|ある|次の)?[^。！？?？]{0,30}(?:数|人数|個数|店舗数|台数|本数|市場規模|売上)[^。！？?？]{0,40}(?:推定|見積も)/g,
  /(?:なぜ|どうして|どのよう|どんな|何を|何が|何で|理由|きっかけ|どう)/g,
  /(?:自己紹介|自己PR|自己ピーアール|志望動機|ガクチカ|学生時代|経験|実績|強み|弱み|長所|短所)/g,
  /(?:挫折|苦労|研究|リーダー|チーム|困難|失敗|成功|学んだこと|取り組み|課題|工夫|役割|成果)/g,
  /(?:フェルミ|推定|概算|見積もり|見積り|市場規模|売上|人数|個数|店舗数|台数|本数|確率)/g,
  /(?:入社|職種|職|コース|当社|弊社|将来|人材)/g,
];
const leadingFillerPattern =
  /^(?:(?:はい|いいよ|よいです|うん|ええ|では|それでは|じゃあ|次に|続いて|まず|最初に|最後に|ありがとうございます|承知しました|ちなみに)[、,\s。]*)+/;
const japaneseCharacterClass = "\u3040-\u30ff\u3400-\u9fff々〆〇ー";
const japaneseInternalSpacePattern = new RegExp(
  `([${japaneseCharacterClass}])\\s+(?=[${japaneseCharacterClass}])`,
  "g",
);
const spaceBeforeJapanesePunctuationPattern = /[\s　]+([、。！？?？])/g;
const spaceAfterJapanesePunctuationPattern = /([、。！？?？])[\s　]+/g;
const duplicatedRequestEndingPattern =
  /(ください|下さい)([。.!！?？\s　]*)\1(?=($|[。.!！?？\s　]))/g;
const localQuestionIntroPattern =
  /(?:では|それでは|じゃあ|次に|続いて|まず|最初に|最後に|ちなみに)/g;
const contextQuestionStartPattern =
  /^(?:その経験|この経験|その強み|この強み|その弱み|この弱み)/;
const nonInterviewMetaPatterns = [
  /(?:質問|聞き方|言い方)[^。！？?？]{0,24}(?:簡潔|短く|短め|もう少し|もうちょっと|もう一度|言い直|噛み砕|トリガー|キーワード)/,
  /(?:トリガーワード|MCテーマ|同じ質問でいい|もう一回言うわ|ごめん)/,
];

export function normalizeCommonTranscriptErrors(text: string): string {
  return text
    .replace(/脂肪(?=(?:理由|動機|して|し|する|され|職))/g, "志望")
    .replace(/死亡(?=(?:理由|動機))/g, "志望")
    .replace(/死望(?=(?:理由|動機))/g, "志望")
    .replace(/志亡(?=(?:理由|動機))/g, "志望")
    .replace(/死亡(?=(?:して|し|する|され|職))/g, "志望")
    .replace(/黒\s*(?=した(?:点|ところ)|した地点)/g, "苦労");
}

export function normalizeTranscriptForSubmit(text: string): string {
  return normalizeCommonTranscriptErrors(text)
    .replace(/\s+/g, " ")
    .replace(japaneseInternalSpacePattern, "$1")
    .replace(spaceBeforeJapanesePunctuationPattern, "$1")
    .replace(spaceAfterJapanesePunctuationPattern, "$1")
    .replace(duplicatedRequestEndingPattern, "$1$2")
    .trim();
}

export function isShortFollowUpQuestion(text: string): boolean {
  const normalized = normalizeTranscriptForSubmit(text);
  return (
    normalized.length < minimumTranscriptLength &&
    shortFollowUpPattern.test(normalized)
  );
}

export function isSubmittableTranscript(text: string): boolean {
  const normalized = normalizeTranscriptForSubmit(text);
  return (
    normalized.length >= minimumTranscriptLength ||
    shortFollowUpPattern.test(normalized)
  );
}

function hasDirectQuestionCue(text: string): boolean {
  return directQuestionPatterns.some((pattern) => pattern.test(text));
}

function looksLikeNonInterviewMeta(text: string): boolean {
  return (
    backchannelPattern.test(text) ||
    hedgeEndingPattern.test(text) ||
    nonInterviewMetaPatterns.some((pattern) => pattern.test(text))
  );
}

function hasSoftQuestionEnd(text: string): boolean {
  return (
    softQuestionEndPattern.test(text) &&
    interrogativePatterns.some((pattern) => pattern.test(text))
  );
}

function endsLikeCompleteQuestion(text: string): boolean {
  if (hedgeEndingPattern.test(text)) {
    return false;
  }
  return (
    completeQuestionEndPatterns.some((pattern) => pattern.test(text)) ||
    hasSoftQuestionEnd(text)
  );
}

/** 質問として言い終わった形で終わっているか。文末の相づちは外して調べる。 */
function hasCompleteQuestionEnd(text: string): boolean {
  if (endsLikeCompleteQuestion(text)) {
    return true;
  }
  const withoutFiller = text.replace(trailingFillerPattern, "");
  return withoutFiller !== text && endsLikeCompleteQuestion(withoutFiller);
}

function questionCueScore(text: string): number {
  let score = 0;
  if (askVerbPatterns.some((pattern) => pattern.test(text))) {
    score += 2;
  }
  if (reasoningCuePatterns.some((pattern) => pattern.test(text))) {
    score += 2;
  }
  if (topicCuePatterns.some((pattern) => pattern.test(text))) {
    score += 1;
  }
  return score;
}

function hasCompleteAskWithQuestionCue(text: string): boolean {
  if (!hasCompleteQuestionEnd(text)) {
    return false;
  }
  return (
    reasoningCuePatterns.some((pattern) => pattern.test(text)) ||
    topicCuePatterns.some((pattern) => pattern.test(text)) ||
    /(?:教えて|聞かせて|話して|説明して|述べて|挙げて|推定して|見積もって|考えて|答えて)/.test(
      text,
    )
  );
}

export function looksLikeInterviewQuestion(text: string): boolean {
  const normalized = normalizeTranscriptForSubmit(text);
  if (!isSubmittableTranscript(normalized)) {
    return false;
  }
  if (looksLikeNonInterviewMeta(normalized)) {
    return false;
  }
  return (
    hasDirectQuestionCue(normalized) ||
    questionCueScore(normalized) >= 3 ||
    hasCompleteAskWithQuestionCue(normalized) ||
    hasSoftQuestionEnd(normalized)
  );
}

export function looksCompleteInterviewQuestion(text: string): boolean {
  const normalized = normalizeTranscriptForSubmit(text);
  if (!looksLikeInterviewQuestion(normalized)) {
    return false;
  }
  return hasCompleteQuestionEnd(normalized);
}

function trimLeadingFiller(text: string): string {
  return normalizeTranscriptForSubmit(text.replace(leadingFillerPattern, ""));
}

function splitTranscriptIntoSentences(text: string): string[] {
  return normalizeTranscriptForSubmit(text)
    .replace(/([。！？?？])/g, "$1\n")
    .split(/\n+/)
    .map((part) => trimLeadingFiller(part))
    .filter(Boolean);
}

function findRawQuestionStartIndexes(text: string): number[] {
  const indexes = new Set<number>();
  for (const pattern of questionStartPatterns) {
    pattern.lastIndex = 0;
    let match = pattern.exec(text);
    while (match) {
      indexes.add(match.index);
      match = pattern.exec(text);
    }
  }
  return [...indexes].sort((a, b) => a - b);
}

function findQuestionStartIndexes(text: string): number[] {
  const indexes = findRawQuestionStartIndexes(text);
  const clusteredIndexes: number[] = [];
  for (const index of indexes) {
    const previousIndex = clusteredIndexes[clusteredIndexes.length - 1];
    const isContextQuestionStart = contextQuestionStartPattern.test(
      text.slice(index),
    );
    if (
      !isContextQuestionStart &&
      previousIndex !== undefined &&
      index - previousIndex <= nestedQuestionCueDistance
    ) {
      continue;
    }
    clusteredIndexes.push(index);
  }
  return clusteredIndexes;
}

function findLastQuestionStart(text: string): number {
  const indexes = findQuestionStartIndexes(text);
  return indexes[indexes.length - 1] ?? -1;
}

function findQuestionCandidateStart(text: string, startIndex: number): number {
  if (startIndex <= trailingQuestionContextLength) {
    return 0;
  }

  const windowStart = Math.max(
    0,
    startIndex - localQuestionIntroLookbackLength,
  );
  const localPrefix = text.slice(windowStart, startIndex);
  localQuestionIntroPattern.lastIndex = 0;
  let introMatch = localQuestionIntroPattern.exec(localPrefix);
  let candidateStart = startIndex;
  while (introMatch) {
    candidateStart = windowStart + introMatch.index;
    introMatch = localQuestionIntroPattern.exec(localPrefix);
  }

  return candidateStart;
}

function trimLongQuestionCandidate(text: string): string {
  const candidate = trimLeadingFiller(text);
  if (candidate.length <= maximumQuestionCandidateLength) {
    return candidate;
  }

  const startIndex = findLastQuestionStart(candidate);
  if (startIndex > 0) {
    const candidateStart = findQuestionCandidateStart(candidate, startIndex);
    const refined = trimLeadingFiller(candidate.slice(candidateStart));
    if (refined.length <= maximumQuestionCandidateLength) {
      return refined;
    }
    return refined.slice(0, maximumQuestionCandidateLength).trim();
  }

  const trailingCandidate = candidate.slice(-maximumQuestionCandidateLength);
  const boundaryIndex = trailingCandidate.search(/[、。！？?？\s]/);
  if (boundaryIndex >= 0) {
    return trimLeadingFiller(trailingCandidate.slice(boundaryIndex + 1));
  }
  return trailingCandidate.trim();
}

function createQuestionCandidates(text: string): string[] {
  const candidates: string[] = [];
  const sentences = splitTranscriptIntoSentences(text);
  const targets =
    sentences.length > 0 ? sentences : [normalizeTranscriptForSubmit(text)];
  // 文の途中から切り出す候補は、短すぎるものを捨てる（「…何ですかね」の「何ですかね」だけを
  // 質問として拾わないため）。短い深掘りは、1 文まるごとのときだけ質問として扱う。
  const pushSlice = (slice: string) => {
    const candidate = trimLeadingFiller(slice);
    if (candidate.length >= minimumTranscriptLength) {
      candidates.push(candidate);
    }
  };

  for (const sentence of targets) {
    candidates.push(sentence);
    for (const startIndex of findQuestionStartIndexes(sentence)) {
      pushSlice(
        sentence.slice(findQuestionCandidateStart(sentence, startIndex)),
      );
    }
  }

  if (sentences.length <= 1) {
    for (const startIndex of findQuestionStartIndexes(text)) {
      pushSlice(text.slice(findQuestionCandidateStart(text, startIndex)));
    }
  }

  return candidates
    .map(trimLongQuestionCandidate)
    .filter((candidate, index, all) => {
      if (!candidate) {
        return false;
      }
      return all.indexOf(candidate) === index;
    });
}

export function extractLikelyInterviewQuestion(text: string): string {
  const normalized = normalizeTranscriptForSubmit(text);
  if (!isSubmittableTranscript(normalized)) {
    return "";
  }

  const questionCandidate = createQuestionCandidates(normalized)
    .reverse()
    .find((candidate) => looksLikeInterviewQuestion(candidate));

  if (questionCandidate) {
    return questionCandidate;
  }

  return looksLikeInterviewQuestion(normalized)
    ? trimLongQuestionCandidate(normalized)
    : "";
}

/** 回答案の生成に添える「面接官の発話」の長さの上限。 */
export const heardContextMaxLength = 240;
// 発話のうち、質問の前にこれだけの中身（相づちやつなぎを除く）があるときだけ添える。
const minimumHeardContextAddition = 4;
const heardContextFillerPattern =
  /(?:よろしくお願いいたします|よろしくお願いします|お願いいたします|お願いします|ありがとうございました|ありがとうございます|承知しました|そうなんですね|そうですね|なるほどですね|なるほど|それでは|ちなみに|じゃあ|いいよ|よいです|えーと|えっと|はい|うん|ええ|えー|へえ|へぇ|へー|あの|では|次に|続いて|まず|最初に|最後に|[、,。.!！?？\s])+/g;

/**
 * 回答案を作るときに添える、質問を含む面接官の発話。
 *
 * 質問は、発話の途中から切り出すことがある（「〇〇さんは社会人と学生の違いって
 * どういうところだと思いますか」から「どういうところだと思いますか」だけ、など）。
 * 切り出した文だけでは、何について聞かれているかが分からない。質問が入っている文と
 * その 1 つ前の文を、質問で終わる形で返す（それより前は、済んだ別の話題のことが多い）。
 * 長いときは後ろから heardContextMaxLength 字に限り、文の切れ目（なければ読点）から
 * 始める。質問の前に中身が無いとき（相づちやつなぎだけのとき）は、添えるものが無いので
 * 空文字を返す。
 */
export function buildHeardContext(text: string, question: string): string {
  const normalized = normalizeTranscriptForSubmit(text);
  const normalizedQuestion = normalizeTranscriptForSubmit(question);
  if (!normalized || !normalizedQuestion) {
    return "";
  }
  const questionStart = normalized.lastIndexOf(normalizedQuestion);
  if (questionStart < 0) {
    return "";
  }
  const end = questionStart + normalizedQuestion.length;
  const lead = normalized.slice(0, questionStart);
  const sentenceEnds = [...lead.matchAll(/[。！？?？]+/g)].map(
    (match) => match.index + match[0].length,
  );
  // 質問が入っている文と、その 1 つ前の文から始める。
  let start = sentenceEnds.at(-2) ?? 0;
  if (end - start > heardContextMaxLength) {
    start = end - heardContextMaxLength;
    const cut = normalized.slice(start, questionStart);
    const sentenceBreak = cut.search(/[。！？?？]/);
    const clauseBreak = cut.search(/[、,]/);
    if (sentenceBreak >= 0) {
      start += sentenceBreak + 1;
    } else if (clauseBreak >= 0) {
      start += clauseBreak + 1;
    }
  }
  start = Math.min(start, questionStart);
  const added = normalized.slice(start, questionStart);
  if (
    added.replace(heardContextFillerPattern, "").length <
    minimumHeardContextAddition
  ) {
    return "";
  }
  return normalized.slice(start, end).trim();
}

export function createTranscriptSubmitKey(id: string, text: string): string {
  return `${id}:${normalizeTranscriptForSubmit(text)}`;
}

export function createTranscriptSubmitFingerprint(text: string): string {
  return trimLeadingFiller(text)
    .toLowerCase()
    .replace(/[、。！？?？\s.,!「」『』（）()[\]{}]/g, "");
}

function countCommonSuffixLength(left: string, right: string): number {
  let length = 0;
  while (
    length < left.length &&
    length < right.length &&
    left[left.length - 1 - length] === right[right.length - 1 - length]
  ) {
    length += 1;
  }
  return length;
}

function createCharacterBigrams(text: string): Set<string> {
  const bigrams = new Set<string>();
  for (let index = 0; index < text.length - 1; index += 1) {
    bigrams.add(text.slice(index, index + 2));
  }
  return bigrams;
}

function calculateBigramSimilarity(left: string, right: string): number {
  const leftBigrams = createCharacterBigrams(left);
  const rightBigrams = createCharacterBigrams(right);
  if (!leftBigrams.size || !rightBigrams.size) {
    return 0;
  }
  let overlap = 0;
  leftBigrams.forEach((bigram) => {
    if (rightBigrams.has(bigram)) {
      overlap += 1;
    }
  });
  return (2 * overlap) / (leftBigrams.size + rightBigrams.size);
}

export function areSimilarTranscriptSubmitFingerprints(
  left: string,
  right: string,
): boolean {
  if (!left || !right) {
    return false;
  }
  if (left === right) {
    return true;
  }

  const [shorter, longer] =
    left.length <= right.length ? [left, right] : [right, left];
  if (
    shorter.length >= minimumContainedFingerprintLength &&
    longer.includes(shorter)
  ) {
    return true;
  }
  const sharedSuffixLength = countCommonSuffixLength(left, right);
  if (
    sharedSuffixLength >= minimumSharedSuffixFingerprintLength &&
    left
      .slice(left.length - sharedSuffixLength)
      .replace(politeQuestionEndingPattern, "").length >=
      minimumSharedSuffixContentLength
  ) {
    return true;
  }
  if (
    shorter.length < minimumSimilarFingerprintLength ||
    longer.length < minimumSimilarFingerprintLength
  ) {
    return false;
  }

  return (
    calculateBigramSimilarity(left, right) >= fingerprintSimilarityThreshold
  );
}

export function findRecentTranscriptSubmitFingerprint(
  fingerprints: Map<string, number>,
  fingerprint: string,
  now: number,
  windowMs: number,
): string | null {
  for (const [key, submittedAt] of fingerprints) {
    if (now - submittedAt > windowMs) {
      fingerprints.delete(key);
      continue;
    }
    if (areSimilarTranscriptSubmitFingerprints(key, fingerprint)) {
      return key;
    }
  }
  return null;
}
