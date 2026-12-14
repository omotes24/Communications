/**
 * グラスをかけている人自身の声かどうかを、フレームごとに判定する。
 *
 * グラスの話者の判定（self / other）だけでは見分けられない。スピーカーから流した相手の声
 * でも、発話ごとに 1〜8 割のフレームが self になる（実機の診断記録）。一方、自分の声は
 * 口のすぐそばで拾うので、相手の声よりずっと大きい（同じ記録で約 10 倍）。そこで
 * 「self と判定され、かつ相手の声の大きいところよりさらに大きい」フレームを自分の声とし、
 * 短い途切れでは判定がぶれないようにする。話者の判定が届かないとき（スマホのマイク）は、
 * 常に false を返す。
 */

export const ownVoiceTuning = {
  /**
   * 相手の声の大きいところ（上位 1 割の音量）の何倍より大きければ、自分の声とみなすか。
   * 相手の声の中央値を基準にすると、相手の声の強い音節が基準を超えて、相手の発話の一部を
   * 本人の声と取り違えることがあった（実 API を使った通しの確認で 1 回）。
   */
  ratioToOthers: 2,
  othersPercentile: 0.9,
  /** 上の基準の下限と上限（0..1 の RMS）。 */
  minRms: 0.03,
  maxRms: 0.08,
  /** 相手の声の大きさがまだ分からないうちの基準。 */
  defaultRms: 0.05,
  /** 相手の声の大きさを見るのに使う、直近のフレームの数と、基準を動かし始める数。 */
  othersWindowFrames: 200,
  othersMinFrames: 40,
  /** 直近 enterWindowSeconds のうち enterSeconds 以上が大きい自分の声なら、話し始めたとみなす。 */
  enterWindowSeconds: 0.3,
  enterSeconds: 0.15,
  /** 大きい自分の声が途切れてから、話し終えたとみなすまでの時間（秒）。 */
  releaseSeconds: 0.6,
  /**
   * 声が小さくて上の判定にかからない人のための、読み上げの時計だけに使う目安。声の入った
   * 直近 labelWindowFrames フレームのうち、self の割合がこれ以上なら、本人が話しているとみなす。
   * 実機の記録では、本人の声は 92〜100% が self、相手の声は最大でも 84% だった。
   */
  labelWindowFrames: 40,
  labelMinFrames: 20,
  labelShare: 0.9,
} as const;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export class OwnVoiceDetector {
  private speaking = false;
  private sinceLoudSeconds = Number.POSITIVE_INFINITY;
  private recent: Array<{ loud: boolean; seconds: number }> = [];
  private readonly others: number[] = [];
  private readonly labels: boolean[] = [];
  private cachedThreshold: number = ownVoiceTuning.defaultRms;
  private observedSinceCache = 0;

  /**
   * 1 フレームの音量（0..1 の RMS）、グラスの話者の判定、長さを渡す。
   * グラスをかけている人が話しているあいだ true。
   */
  update(level: number, isSelf: boolean, frameSeconds: number): boolean {
    if (!(frameSeconds > 0)) {
      return this.speaking;
    }
    const loud = isSelf && level >= this.threshold();
    this.recent.push({ loud, seconds: frameSeconds });
    let windowSeconds = this.recent.reduce(
      (sum, frame) => sum + frame.seconds,
      0,
    );
    while (
      this.recent.length > 1 &&
      windowSeconds - this.recent[0].seconds >=
        ownVoiceTuning.enterWindowSeconds - 1e-9
    ) {
      windowSeconds -= this.recent[0].seconds;
      this.recent.shift();
    }
    this.sinceLoudSeconds = loud ? 0 : this.sinceLoudSeconds + frameSeconds;

    if (this.speaking) {
      if (this.sinceLoudSeconds >= ownVoiceTuning.releaseSeconds - 1e-9) {
        this.speaking = false;
      }
    } else {
      const loudSeconds = this.recent.reduce(
        (sum, frame) => sum + (frame.loud ? frame.seconds : 0),
        0,
      );
      // 浮動小数の誤差で、ちょうど基準の長さが届かなくなるのを避ける。
      if (loudSeconds >= ownVoiceTuning.enterSeconds - 1e-9) {
        this.speaking = true;
      }
    }
    return this.speaking;
  }

  /**
   * 声の入ったフレームについて、音量、話者の判定、update() の結果を知らせる。
   * 本人の声ではないフレームから、相手の声の大きさを見積もる。
   */
  observeSpeech(level: number, isSelf: boolean, own: boolean): void {
    this.labels.push(isSelf);
    if (this.labels.length > ownVoiceTuning.labelWindowFrames) {
      this.labels.shift();
    }
    if (own) {
      return;
    }
    this.others.push(level);
    if (this.others.length > ownVoiceTuning.othersWindowFrames) {
      this.others.shift();
    }
    this.observedSinceCache += 1;
  }

  /**
   * グラスの判定だけで見たとき、本人が話し続けていそうか。読み上げの時計にだけ使う
   * （質問の検知から外す判断には使わない。相手の声でもまれに当てはまるため）。
   */
  selfLabelDominant(): boolean {
    if (this.labels.length < ownVoiceTuning.labelMinFrames) {
      return false;
    }
    const selfFrames = this.labels.reduce(
      (count, isSelf) => count + (isSelf ? 1 : 0),
      0,
    );
    return selfFrames / this.labels.length >= ownVoiceTuning.labelShare;
  }

  /** いまの基準（これ以上の音量で、self と判定されたフレームを自分の声とみなす）。 */
  threshold(): number {
    if (this.others.length < ownVoiceTuning.othersMinFrames) {
      return ownVoiceTuning.defaultRms;
    }
    // 毎フレーム並べ替えずに済むよう、10 フレームに 1 回だけ計算し直す。
    if (this.observedSinceCache >= 10) {
      this.observedSinceCache = 0;
      const sorted = this.others.slice().sort((left, right) => left - right);
      const loudLevel =
        sorted[
          Math.min(
            sorted.length - 1,
            Math.floor(sorted.length * ownVoiceTuning.othersPercentile),
          )
        ];
      this.cachedThreshold = clamp(
        loudLevel * ownVoiceTuning.ratioToOthers,
        ownVoiceTuning.minRms,
        ownVoiceTuning.maxRms,
      );
    }
    return this.cachedThreshold;
  }

  reset(): void {
    this.speaking = false;
    this.sinceLoudSeconds = Number.POSITIVE_INFINITY;
    this.recent = [];
    this.others.length = 0;
    this.labels.length = 0;
    this.cachedThreshold = ownVoiceTuning.defaultRms;
    this.observedSinceCache = 0;
  }
}
