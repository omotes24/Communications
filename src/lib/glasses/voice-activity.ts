/**
 * 発話の切れ目で文字起こしを確定させるための、声の検出と確定のタイミング。
 *
 * 文字起こしのモデルは、確定（input_audio_buffer.commit）を送った区切りごとに文を仕上げる。
 * 一定間隔で機械的に確定すると単語の途中で区切られて誤認識が増えるので、
 * 話し終わり（声が止んでしばらく経ったところ）で確定する。表示を持たない純粋なロジックだけを置く。
 */

export const voiceActivityTuning = {
  /** 雑音の大きさを見る時間の幅（秒）。 */
  floorWindowSeconds: 8,
  /**
   * この間の音量の、下から何割のところを雑音の大きさとみなすか。
   * いちばん小さい音量を雑音とみなすと、雑音が揺れる場所では基準が下がりすぎて、
   * 検出が「声あり」のまま戻らなくなる（実機では全区切りが機械的な 2 秒ごとになった）。
   */
  floorPercentile: 0.1,
  /**
   * 雑音の何倍より大きければ、声が始まったとみなすか。
   * 実機に近い音量の列（雑音 0.006、相手の声 0.010〜0.018）で比べて決めた。この設定で、
   * 雑音を声とする割合は 1% 未満、言い終わりの間を見逃す割合は 4% ほど。
   */
  speechRatio: 1.8,
  /**
   * 声が続いている間は、この倍率まで下がっても声とみなす。
   * 文末（〜ですか、〜でしょうか）は小さく言い終わることが多く、始まりと同じ基準では取りこぼす。
   */
  continueRatio: 1.4,
  /** 声が続いているとみなす時間（秒）。最後に声を検出してからこの間は、低い基準を使う。 */
  continueSeconds: 0.3,
  /** これより小さい音量は、雑音が小さくても声とみなさない（0..1）。 */
  minSpeechRms: 0.002,
  /** 音量をならす強さ（0..1）。1 フレームだけの突発的な音を声としないため。 */
  smoothing: 0.5,
} as const;

/** 音声フレームの音量から、声が入っているかを判定する。基準は周りの雑音に合わせて動く。 */
export class VoiceActivityDetector {
  private readonly frames: Array<{ level: number; seconds: number }> = [];
  private seconds = 0;
  private smoothed: number | null = null;
  private sinceSpeechSeconds = Number.POSITIVE_INFINITY;

  /**
   * 1 フレームの音量（0..1 の RMS）と長さを渡す。声が入っていれば true。
   * hold は、グラスをかけている人自身が話しているフレームで true にする。自分の声は
   * 桁違いに大きいので雑音の見積もりには入れず、声ありとして返す。
   */
  update(rms: number, frameSeconds: number, hold = false): boolean {
    if (!(frameSeconds > 0)) {
      return false;
    }
    if (hold) {
      this.sinceSpeechSeconds = 0;
      return true;
    }
    const level =
      this.smoothed === null
        ? rms
        : this.smoothed + (rms - this.smoothed) * voiceActivityTuning.smoothing;
    this.smoothed = level;
    this.frames.push({ level, seconds: frameSeconds });
    this.seconds += frameSeconds;
    while (
      this.frames.length > 1 &&
      this.seconds - this.frames[0].seconds >=
        voiceActivityTuning.floorWindowSeconds
    ) {
      this.seconds -= this.frames[0].seconds;
      this.frames.shift();
    }
    const sorted = this.frames
      .map((frame) => frame.level)
      .sort((left, right) => left - right);
    const floor =
      sorted[
        Math.min(
          sorted.length - 1,
          Math.floor(sorted.length * voiceActivityTuning.floorPercentile),
        )
      ];
    const ratio =
      this.sinceSpeechSeconds <= voiceActivityTuning.continueSeconds
        ? voiceActivityTuning.continueRatio
        : voiceActivityTuning.speechRatio;
    const speech =
      level > Math.max(voiceActivityTuning.minSpeechRms, floor * ratio);
    this.sinceSpeechSeconds = speech
      ? 0
      : this.sinceSpeechSeconds + frameSeconds;
    return speech;
  }

  reset(): void {
    this.frames.length = 0;
    this.seconds = 0;
    this.smoothed = null;
    this.sinceSpeechSeconds = Number.POSITIVE_INFINITY;
  }
}

export const utteranceCommitTuning = {
  /**
   * 声が止んでから確定を送るまでの間（ミリ秒）。文の途中の短い間で区切ると、区切りごとに
   * 句点が付いて質問文が分かれてしまうので、言い終わりとみなせる長さを待つ。面接官は質問の
   * 終わり（「〜ございますか」）の前で 0.7〜0.9 秒ほど間をあけることがあり、そこで切ると
   * 質問の終わりだけが短い断片になって、文字起こしが崩れる（実際の面接動画で確かめた）。
   */
  endPauseMs: 1_000,
  /**
   * 文字起こしの途中経過が言いかけ（「〜と言われ」「〜ないときって」）で終わっているときは、
   * 声が止んでからこの時間まで確定を待つ。面接官は質問の終わり（「ますか」）を小さな声で、
   * 間をあけて言うことがあり、先に区切ると終わりだけが短い断片になって文字にならない。
   */
  maxEndPauseMs: 2_000,
  /**
   * 文字起こしの途中経過が句点や疑問符で終わっているときは、声が止んでこの時間で区切る。
   * 「ありがとうございます。」のあとに続けて質問が来ると、同じ区切りの中の質問の部分を
   * 文字起こしが落とすことがあるため、言い終わった文はすぐ区切って、次の文を新しい区切りにする。
   * 質問の終わりも早く確定するので、回答案が早く出る。
   */
  minEndPauseMs: 600,
  /** 最後の声がストリームに出終わってから、確定を送るまでに置く余裕（送信の遅れのぶん）。 */
  sendMarginMs: 250,
  /**
   * 話が続いているとき、この長さを超えたら次の息継ぎで区切る。面接官の質問は前置きを含めて
   * 10 秒を超えることが多く、短いと「〜ありますか」の「か」の手前で切れて、質問の終わりが
   * 次の区切りに回る（短い断片は文字起こしが空で返り、質問として検知できない）。
   */
  softMaxUtteranceMs: 15_000,
  /** 息継ぎとみなす無音の長さ。 */
  breathMs: 300,
  /** 息継ぎがなくても、この長さで必ず区切る。 */
  hardMaxUtteranceMs: 20_000,
  /**
   * 声の検出が「声あり」のまま戻らなくなったときの区切りの間隔。雑音が大きく揺れる場所で
   * 起こりうる。息継ぎのないまま hardMaxUtteranceMs に達したらそうなったとみなし、次に
   * 声の止んだところを検出できるまでは、この間隔で機械的に区切る。
   */
  stuckIntervalMs: 2_000,
  /**
   * 声がないまま音声だけが溜まったとき、この間隔で区切って流す。
   * 声を検出できていないとき（声が小さすぎる場合など）にも、文字起こしがこの間隔で届く。
   */
  idleCommitMs: 2_500,
} as const;

export type CommitReason = "utterance" | "long" | "idle" | "stuck" | "switch";

/** 文字起こしの途中経過が、言い終わった形で終わっているか（句点、「です」「ますか」など）。 */
const finishedTextPattern =
  /(?:[。？?！!]|です|ます|ました|でした|ません|ください|でしょう|か|かね|ね|よ|わ)$/;

/** 途中経過が句点・疑問符・感嘆符で終わっているか（文字起こしが文の終わりと判断した）。 */
export function endsWithSentenceMark(text: string): boolean {
  return /[。？?！!]$/.test(text.replace(/[\s　]+$/g, ""));
}

/** 途中経過が言いかけで終わっているか。まだ文字が届いていないときは false。 */
export function looksUnfinishedText(text: string): boolean {
  const trimmed = text.replace(/[\s　]+$/g, "");
  return trimmed.length > 0 && !finishedTextPattern.test(trimmed);
}

export type UtteranceCommitterOptions = {
  /**
   * 言い終わりで区切る前に呼ぶ。true を返すと、声が止んでから maxEndPauseMs までは区切らずに
   * 待つ（いまの発話の文字起こしが言いかけで終わっているとき）。
   */
  holdEnd?: () => boolean;
  /**
   * 言い終わりで区切る前に呼ぶ。true を返すと、声が止んで minEndPauseMs たったところで区切る
   * （いまの発話の文字起こしが文の終わりで終わっているとき）。
   */
  endEarly?: () => boolean;
};

/** 1 本の音声ストリームについて、いつ確定を送るかを決める。 */
export class UtteranceCommitter {
  private hasAudio = false;
  private speechStartMs: number | null = null;
  private lastSpeechHeardMs = 0;
  private lastSpeechPlayedUntilMs = 0;
  private lastCommitMs: number;
  private detectorStuck = false;
  /** 文の途中だったので、長い発話を息継ぎで切らずに待ったか。 */
  private heldBreath = false;

  private readonly holdEnd: (() => boolean) | null;
  private readonly endEarly: (() => boolean) | null;

  constructor(nowMs = 0, options: UtteranceCommitterOptions = {}) {
    this.lastCommitMs = nowMs;
    this.holdEnd = options.holdEnd ?? null;
    this.endEarly = options.endEarly ?? null;
  }

  /**
   * ストリームへ流した 1 フレームを知らせる。
   * playedUntilMs は、そのフレームの音がストリームに出終わる時刻（送り出しの待ちを含む）。
   */
  onAudio(speech: boolean, playedUntilMs: number, nowMs: number): void {
    this.hasAudio = true;
    if (!speech) {
      return;
    }
    if (this.speechStartMs === null) {
      this.speechStartMs = nowMs;
    }
    this.lastSpeechHeardMs = nowMs;
    this.lastSpeechPlayedUntilMs = Math.max(
      this.lastSpeechPlayedUntilMs,
      playedUntilMs,
    );
  }

  /** いま確定を送るべきなら理由を返す。返したあとは、次の区切りを数え始める。 */
  poll(nowMs: number): CommitReason | null {
    if (!this.hasAudio) {
      return null;
    }
    if (this.speechStartMs === null) {
      const quietMs = nowMs - this.lastCommitMs;
      if (quietMs >= utteranceCommitTuning.endPauseMs) {
        // 声のない時間を検出できているので、検出は働いている。
        this.detectorStuck = false;
      }
      return quietMs >= utteranceCommitTuning.idleCommitMs
        ? this.commit("idle", nowMs)
        : null;
    }
    const pauseMs = nowMs - this.lastSpeechHeardMs;
    // 最後の声がまだ送り出しの途中なら、確定は待つ（語尾が次の区切りに回るのを防ぐ）。
    const flushed =
      nowMs >=
      this.lastSpeechPlayedUntilMs + utteranceCommitTuning.sendMarginMs;
    if (
      this.endEarly &&
      pauseMs >= utteranceCommitTuning.minEndPauseMs &&
      pauseMs < utteranceCommitTuning.endPauseMs &&
      flushed &&
      this.endEarly()
    ) {
      this.detectorStuck = false;
      return this.commit("utterance", nowMs);
    }
    if (pauseMs >= utteranceCommitTuning.endPauseMs && flushed) {
      if (
        this.holdEnd &&
        pauseMs < utteranceCommitTuning.maxEndPauseMs &&
        this.holdEnd()
      ) {
        return null;
      }
      this.detectorStuck = false;
      return this.commit("utterance", nowMs);
    }
    const spokenMs = nowMs - this.speechStartMs;
    if (this.detectorStuck) {
      return spokenMs >= utteranceCommitTuning.stuckIntervalMs
        ? this.commit("stuck", nowMs)
        : null;
    }
    if (spokenMs >= utteranceCommitTuning.hardMaxUtteranceMs) {
      // 息継ぎがあったのに文の途中だったから待ったのなら、検出は働いている。
      this.detectorStuck = !this.heldBreath;
      return this.commit("long", nowMs);
    }
    if (
      spokenMs >= utteranceCommitTuning.softMaxUtteranceMs &&
      pauseMs >= utteranceCommitTuning.breathMs &&
      flushed
    ) {
      // 文の途中（「〜必要があると」）の息継ぎでは切らず、文の切れ目の息継ぎまで待つ。
      // 実際の面接動画で、長い前置きの質問がここで切れ、結び（「思いますか」）だけの
      // 短い区切りが文字にならなかった。
      if (this.holdEnd && this.holdEnd()) {
        this.heldBreath = true;
        return null;
      }
      return this.commit("long", nowMs);
    }
    return null;
  }

  /**
   * 話し手が替わったときに呼ぶ。ここまでの音声を 1 つの発話として区切る。
   * 相手の質問と自分の回答が、同じ発話に混ざらないようにする。音声が無ければ null。
   */
  cut(nowMs: number): CommitReason | null {
    return this.hasAudio ? this.commit("switch", nowMs) : null;
  }

  reset(nowMs: number): void {
    this.detectorStuck = false;
    this.restart(nowMs);
  }

  /** 次の区切りを数え始める。検出が戻らなくなっているかどうかは持ち越す。 */
  private restart(nowMs: number): void {
    this.hasAudio = false;
    this.heldBreath = false;
    this.speechStartMs = null;
    this.lastSpeechHeardMs = 0;
    this.lastSpeechPlayedUntilMs = 0;
    this.lastCommitMs = nowMs;
  }

  private commit(reason: CommitReason, nowMs: number): CommitReason {
    this.restart(nowMs);
    return reason;
  }
}
