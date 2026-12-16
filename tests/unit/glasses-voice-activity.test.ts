import { describe, expect, it } from "vitest";

import { OwnVoiceDetector, ownVoiceTuning } from "@/lib/glasses/own-voice";
import {
  endsWithSentenceMark,
  looksUnfinishedText,
  UtteranceCommitter,
  utteranceCommitTuning,
  VoiceActivityDetector,
} from "@/lib/glasses/voice-activity";

const frame = 0.05;

/** 再現できる乱数（0..1）。 */
function createRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 実機の診断記録に合わせた音量の作り手。雑音は 0.0065 を中心に 3 割ほど揺れ、
 * スピーカーから流した相手の声は 0.016 を中心に大きく揺れる（音節の谷では雑音まで落ちる）。
 */
function createLevels(seed: number) {
  const random = createRandom(seed);
  const gaussian = () =>
    Math.sqrt(-2 * Math.log(random() || 1e-9)) *
    Math.cos(2 * Math.PI * random());
  return {
    noise: () => 0.0065 * Math.exp(gaussian() * 0.15),
    speech: () =>
      random() < 0.12
        ? 0.0065 * Math.exp(gaussian() * 0.15)
        : 0.0065 + 0.012 * Math.exp(gaussian() * 0.45),
    ownVoice: () =>
      random() < 0.1 ? 0.012 : 0.09 * Math.exp(gaussian() * 0.5),
    random,
  };
}

describe("voice activity detector", () => {
  it("does not take fluctuating background noise for speech", () => {
    const detector = new VoiceActivityDetector();
    const levels = createLevels(1);
    let speechFrames = 0;
    for (let index = 0; index < 600; index += 1) {
      if (detector.update(levels.noise(), frame)) {
        speechFrames += 1;
      }
    }
    // 30 秒の雑音。声とされるフレームはほとんど無い。
    expect(speechFrames).toBeLessThan(600 * 0.03);
  });

  it("finds the pauses in quiet speech over that noise", () => {
    const detector = new VoiceActivityDetector();
    const levels = createLevels(2);
    for (let index = 0; index < 60; index += 1) {
      detector.update(levels.noise(), frame);
    }
    let inSpeech = 0;
    let speechTotal = 0;
    let inPause = 0;
    let pauseTotal = 0;
    // 3 秒話して 0.8 秒黙る、を 8 回。
    for (let round = 0; round < 8; round += 1) {
      for (let index = 0; index < 60; index += 1) {
        speechTotal += 1;
        if (detector.update(levels.speech(), frame)) {
          inSpeech += 1;
        }
      }
      for (let index = 0; index < 16; index += 1) {
        const speech = detector.update(levels.noise(), frame);
        // 声が止んだ直後の 0.3 秒は、声の続きとして扱ってよい。
        if (index >= 6) {
          pauseTotal += 1;
          if (speech) {
            inPause += 1;
          }
        }
      }
    }
    expect(inSpeech / speechTotal).toBeGreaterThan(0.75);
    expect(inPause / pauseTotal).toBeLessThan(0.05);
  });

  it("keeps a quiet sentence ending as speech once speech has started", () => {
    const detector = new VoiceActivityDetector();
    for (let index = 0; index < 100; index += 1) {
      detector.update(0.004, frame);
    }
    // 雑音の 1.7 倍の小さな声は、いきなり出てきても声とはみなさない。
    expect(detector.update(0.0068, frame)).toBe(false);
    expect(detector.update(0.0068, frame)).toBe(false);
    // 声が始まったあとなら、同じ大きさでも声の続きとして扱う。
    expect(detector.update(0.04, frame)).toBe(true);
    expect(detector.update(0.0068, frame)).toBe(true);
    expect(detector.update(0.0068, frame)).toBe(true);
    // 雑音の大きさまで落ちたら、声は終わり。
    let speechFrames = 0;
    for (let index = 0; index < 30; index += 1) {
      if (detector.update(0.0042, frame)) {
        speechFrames += 1;
      }
    }
    // ならした音量が落ちきるまでの 1〜2 フレームだけ、声として残る。
    expect(speechFrames).toBeLessThanOrEqual(2);
    expect(detector.update(0.0068, frame)).toBe(false);
  });

  it("leaves the wearer's own loud voice out of the noise estimate", () => {
    const detector = new VoiceActivityDetector();
    const levels = createLevels(3);
    for (let index = 0; index < 60; index += 1) {
      detector.update(levels.noise(), frame);
    }
    // 30 秒、自分が大きな声で話す。そのあいだは声ありとして返す。
    for (let index = 0; index < 600; index += 1) {
      expect(detector.update(levels.ownVoice(), frame, true)).toBe(true);
    }
    // 話し終えた直後から、相手の小さな声と雑音を見分けられる。
    let noiseAsSpeech = 0;
    for (let index = 0; index < 20; index += 1) {
      if (detector.update(levels.noise(), frame) && index >= 6) {
        noiseAsSpeech += 1;
      }
    }
    expect(noiseAsSpeech).toBeLessThanOrEqual(1);
    let speechFrames = 0;
    for (let index = 0; index < 60; index += 1) {
      if (detector.update(levels.speech(), frame)) {
        speechFrames += 1;
      }
    }
    expect(speechFrames).toBeGreaterThan(60 * 0.75);
  });

  it("treats digital silence and very quiet input as no speech", () => {
    const detector = new VoiceActivityDetector();
    expect(detector.update(0, frame)).toBe(false);
    expect(detector.update(0.0015, frame)).toBe(false);
    expect(detector.update(0.02, frame)).toBe(true);
    expect(detector.update(0, 0)).toBe(false);
  });
});

describe("own voice detector", () => {
  it("needs both the glasses' judgement and loudness", () => {
    const detector = new OwnVoiceDetector();
    // 相手の声が self と判定されても、小さければ自分の声にしない。
    for (let index = 0; index < 40; index += 1) {
      expect(detector.update(0.02, true, frame)).toBe(false);
    }
    // 大きくても、other と判定されていれば自分の声にしない。
    for (let index = 0; index < 40; index += 1) {
      expect(detector.update(0.1, false, frame)).toBe(false);
    }
    // self で大きい声が 0.15 秒続いたら、話し始めたとみなす。
    expect(detector.update(0.1, true, frame)).toBe(false);
    expect(detector.update(0.1, true, frame)).toBe(false);
    expect(detector.update(0.1, true, frame)).toBe(true);
  });

  it("holds through short dips and lets go after a real pause", () => {
    const detector = new OwnVoiceDetector();
    detector.update(0.1, true, frame);
    detector.update(0.1, true, frame);
    expect(detector.update(0.1, true, frame)).toBe(true);
    // 0.4 秒の谷（息継ぎ、判定の入れ替わり）では離さない。
    for (let index = 0; index < 8; index += 1) {
      expect(detector.update(0.008, index % 2 === 0, frame)).toBe(true);
    }
    expect(detector.update(0.12, true, frame)).toBe(true);
    // 0.6 秒とぎれたら、話し終えたとみなす。
    const states = [];
    for (let index = 0; index < 13; index += 1) {
      states.push(detector.update(0.007, false, frame));
    }
    expect(states.slice(0, 11).every(Boolean)).toBe(true);
    expect(states[12]).toBe(false);
  });

  it("sets the loudness bar above the loud parts of the other voice", () => {
    const detector = new OwnVoiceDetector();
    expect(detector.threshold()).toBe(ownVoiceTuning.defaultRms);
    // 相手の声は 0.012 前後で、強い音節は 0.03 まで上がる。
    for (let index = 0; index < 100; index += 1) {
      detector.observeSpeech(index % 8 === 0 ? 0.03 : 0.012, false, false);
    }
    expect(detector.threshold()).toBeCloseTo(0.06, 5);
    // 相手の声がとても小さい、または大きいときは、決めた範囲に収める。
    for (let index = 0; index < 200; index += 1) {
      detector.observeSpeech(0.004, false, false);
    }
    expect(detector.threshold()).toBe(ownVoiceTuning.minRms);
    for (let index = 0; index < 200; index += 1) {
      detector.observeSpeech(0.06, true, false);
    }
    expect(detector.threshold()).toBe(ownVoiceTuning.maxRms);
    // 本人の声は、相手の声の大きさの見積もりに入れない。
    for (let index = 0; index < 200; index += 1) {
      detector.observeSpeech(0.2, true, true);
    }
    expect(detector.threshold()).toBe(ownVoiceTuning.maxRms);
  });

  it("notices a soft-spoken wearer from the glasses' judgement alone", () => {
    const detector = new OwnVoiceDetector();
    expect(detector.selfLabelDominant()).toBe(false);
    // 声は小さい（0.02）が、ずっと self と判定されている。
    for (let index = 0; index < 30; index += 1) {
      expect(detector.update(0.02, true, frame)).toBe(false);
      detector.observeSpeech(0.02, true, false);
    }
    expect(detector.selfLabelDominant()).toBe(true);
    // 相手の声は、self の判定が 8 割あっても当てはまらない。
    for (let index = 0; index < 40; index += 1) {
      detector.observeSpeech(0.012, index % 5 !== 0, false);
    }
    expect(detector.selfLabelDominant()).toBe(false);
  });

  it("tells the wearer from a voice on a loudspeaker, as recorded on the device", () => {
    const detector = new OwnVoiceDetector();
    const voice = new VoiceActivityDetector();
    const levels = createLevels(4);
    const run = (
      count: number,
      level: () => number,
      selfShare: number,
    ): number => {
      let own = 0;
      for (let index = 0; index < count; index += 1) {
        const value = level();
        const isSelf = levels.random() < selfShare;
        const speaking = detector.update(value, isSelf, frame);
        if (voice.update(value, frame, speaking)) {
          detector.observeSpeech(value, isSelf, speaking);
        }
        if (speaking) {
          own += 1;
        }
      }
      return own / count;
    };
    run(40, levels.noise, 0.3);
    // スピーカーの声。グラスは 3〜8 割を self と判定する。強い音節でも取り違えない。
    expect(run(2000, levels.speech, 0.3)).toBe(0);
    expect(run(2000, levels.speech, 0.8)).toBe(0);
    // 自分の声。95% が self で、音量は約 10 倍。
    expect(run(600, levels.ownVoice, 0.95)).toBeGreaterThan(0.95);
    // 話し終えたあと、スピーカーの声を自分の声と取り違えない。
    run(12, levels.noise, 0.3);
    expect(run(2000, levels.speech, 0.5)).toBe(0);
  });
});

/**
 * 20ms ごとのフレームを流し、確定が出た時刻と理由を集める。
 * queueMs は、フレームがストリームに出終わるまでの送り出しの待ち。
 */
function simulate(
  speechAt: (ms: number) => boolean,
  totalMs: number,
  queueMs = 60,
  holdEnd?: (ms: number) => boolean,
  endEarly?: (ms: number) => boolean,
) {
  let current = 0;
  const committer = new UtteranceCommitter(0, {
    ...(holdEnd ? { holdEnd: () => holdEnd(current) } : {}),
    ...(endEarly ? { endEarly: () => endEarly(current) } : {}),
  });
  const commits: Array<{ at: number; reason: string }> = [];
  for (let now = 0; now <= totalMs; now += 20) {
    current = now;
    committer.onAudio(speechAt(now), now + queueMs, now);
    const reason = committer.poll(now);
    if (reason) {
      commits.push({ at: now, reason });
    }
  }
  return commits;
}

describe("utterance committer", () => {
  const { endPauseMs, sendMarginMs } = utteranceCommitTuning;
  // 確定は、条件を満たしたあと最初に届くフレーム（20ms 刻み）で出る。
  const nextFrame = (ms: number) => Math.ceil(ms / 20) * 20;

  it("commits once, shortly after the speaker stops", () => {
    // 1.0〜4.0 秒に話す（最後の声のフレームは 3.98 秒）。
    const commits = simulate((ms) => ms >= 1000 && ms < 4000, 12_000);
    expect(commits[0]).toEqual({
      at: nextFrame(3980 + endPauseMs),
      reason: "utterance",
    });
    // そのあとは無音なので、間をあけて流すだけ。
    expect(commits.length).toBeGreaterThan(1);
    expect(commits.slice(1).every((commit) => commit.reason === "idle")).toBe(
      true,
    );
  });

  it("does not split a sentence at a short pause", () => {
    // 0.5 秒の間をはさんで話し続ける。
    const commits = simulate(
      (ms) => (ms >= 500 && ms < 2500) || (ms >= 3000 && ms < 5000),
      6500,
    );
    expect(commits.filter((commit) => commit.reason === "utterance")).toEqual([
      { at: nextFrame(4980 + endPauseMs), reason: "utterance" },
    ]);
  });

  it("waits for the audio still queued in the bridge before committing", () => {
    // 送り出しの待ちが 0.9 秒あると、言い終わりの判定より後ろへずれる。
    const commits = simulate((ms) => ms >= 1000 && ms < 3000, 6000, 900);
    expect(commits[0]).toEqual({
      at: nextFrame(2980 + 900 + sendMarginMs),
      reason: "utterance",
    });
  });

  it("cuts very long speech at a breath, or by force", () => {
    const { softMaxUtteranceMs, hardMaxUtteranceMs, breathMs } =
      utteranceCommitTuning;
    // 区切りの長さを 0.5 秒過ぎたところに、0.5 秒の息継ぎがある長い発話。
    const withBreath = simulate(
      (ms) => ms < softMaxUtteranceMs + 500 || ms >= softMaxUtteranceMs + 1000,
      softMaxUtteranceMs + 3000,
    );
    expect(withBreath[0]?.reason).toBe("long");
    expect(withBreath[0]?.at).toBeGreaterThanOrEqual(
      softMaxUtteranceMs + 480 + breathMs,
    );
    expect(withBreath[0]?.at).toBeLessThan(softMaxUtteranceMs + 1000);

    const withoutBreath = simulate(() => true, hardMaxUtteranceMs + 2000);
    expect(withoutBreath[0]).toEqual({
      at: hardMaxUtteranceMs,
      reason: "long",
    });
  });

  it("does not cut a long question at a breath in the middle of a sentence", () => {
    const {
      softMaxUtteranceMs,
      hardMaxUtteranceMs,
      endPauseMs: pause,
    } = utteranceCommitTuning;
    // 区切りの長さを過ぎたあと、文の途中（文字起こしが「〜必要があると」）で 0.5 秒の
    // 息継ぎ、そのあと 2 秒で言い終わる。
    const breathAt = softMaxUtteranceMs + 500;
    const endAt = softMaxUtteranceMs + 3000;
    const commits = simulate(
      (ms) => ms < breathAt || (ms >= breathAt + 500 && ms < endAt),
      endAt + 3000,
      60,
      (ms) => ms < endAt,
    );
    // 文の途中の息継ぎでは切らず、言い終わってから 1 つの区切りにする。
    expect(commits[0]?.at).toBeGreaterThanOrEqual(endAt);
    expect(commits[0]?.at).toBeLessThan(endAt + pause + 100);

    // 文の途中のまま話し続けたら、上限で切る。検出は働いているので、そのあとも
    // 2 秒ごとの機械的な区切りにはしない。
    const long = simulate(
      (ms) =>
        (ms < breathAt || ms >= breathAt + 500) &&
        ms < hardMaxUtteranceMs + 4000,
      hardMaxUtteranceMs + 8000,
      60,
      () => true,
    );
    expect(long[0]).toEqual({ at: hardMaxUtteranceMs, reason: "long" });
    expect(long.some((commit) => commit.reason === "stuck")).toBe(false);
  });

  it("keeps a long interviewer question in one piece", () => {
    // 前置きから質問の終わりまで 13 秒。途中に 0.3〜0.5 秒の息継ぎがいくつかある。
    const commits = simulate(
      (ms) =>
        ms >= 500 &&
        ms < 13_500 &&
        !(ms >= 4000 && ms < 4400) &&
        !(ms >= 8000 && ms < 8500) &&
        !(ms >= 12_000 && ms < 12_350),
      16_000,
    );
    expect(commits).toEqual([
      { at: nextFrame(13_480 + endPauseMs), reason: "utterance" },
    ]);
  });

  it("falls back to fixed intervals while the detector reports speech without a break", () => {
    const { hardMaxUtteranceMs, stuckIntervalMs } = utteranceCommitTuning;
    // 区切りの上限より 6 秒長く、検出が「声あり」のまま。そのあと 1.5 秒の無音、5 秒の発話、
    // 無音と続く。
    const commits = simulate(
      (ms) =>
        ms < hardMaxUtteranceMs + 6000 ||
        (ms >= hardMaxUtteranceMs + 7500 && ms < hardMaxUtteranceMs + 12_500),
      hardMaxUtteranceMs + 15_000,
    );
    const stuckStep = stuckIntervalMs + 20;
    expect(commits).toEqual([
      // 最初の区切りまでは待つが、そのあとは 2 秒ごとに文字起こしが届く。
      { at: hardMaxUtteranceMs, reason: "long" },
      { at: hardMaxUtteranceMs + stuckStep, reason: "stuck" },
      { at: hardMaxUtteranceMs + stuckStep * 2, reason: "stuck" },
      { at: hardMaxUtteranceMs + stuckStep * 3, reason: "stuck" },
      // 声の止んだところを検出できたら、言い終わりで区切る動きに戻る。
      {
        at: nextFrame(hardMaxUtteranceMs + 12_480 + endPauseMs),
        reason: "utterance",
      },
    ]);
  });

  it("waits a little longer while the transcript ends mid-sentence", () => {
    const { maxEndPauseMs } = utteranceCommitTuning;
    // 「〜と言われ」まで話して 1.5 秒の間、そのあと小さな声で「ますか」。
    const speechAt = (ms: number) =>
      (ms >= 500 && ms < 4000) || (ms >= 5500 && ms < 6000);
    // 文字起こしが言いかけのあいだは区切らず、終わりまで 1 つの発話にする。
    const held = simulate(speechAt, 10_000, 60, (ms) => ms < 6200).filter(
      (commit) => commit.reason === "utterance",
    );
    expect(held).toEqual([
      { at: nextFrame(5980 + endPauseMs), reason: "utterance" },
    ]);
    // 言い終わった形なら、いつもどおり区切る。
    const notHeld = simulate(speechAt, 10_000, 60, () => false);
    expect(notHeld[0]).toEqual({
      at: nextFrame(3980 + endPauseMs),
      reason: "utterance",
    });
    // 言いかけのままでも、待つのは maxEndPauseMs まで。
    const capped = simulate(
      (ms) => ms >= 500 && ms < 4000,
      10_000,
      60,
      () => true,
    );
    expect(capped[0]).toEqual({
      at: nextFrame(3980 + maxEndPauseMs),
      reason: "utterance",
    });
  });

  it("cuts sooner once the transcript ends a sentence", () => {
    const { minEndPauseMs } = utteranceCommitTuning;
    // 「ありがとうございます。」のあと 0.8 秒あけて、質問が続く。
    const speechAt = (ms: number) =>
      (ms >= 500 && ms < 1500) || (ms >= 2300 && ms < 5000);
    const commits = simulate(speechAt, 9000, 60, undefined, () => true).filter(
      (commit) => commit.reason === "utterance",
    );
    // 「ありがとうございます。」と質問を、別の区切りにする。
    expect(commits[0]).toEqual({
      at: nextFrame(1480 + minEndPauseMs),
      reason: "utterance",
    });
    expect(commits[1]).toEqual({
      at: nextFrame(4980 + minEndPauseMs),
      reason: "utterance",
    });
    // 文の終わりが見えないときは、いつもどおり 1 つの区切りのまま待つ。
    const plain = simulate(speechAt, 9000).filter(
      (commit) => commit.reason === "utterance",
    );
    expect(plain).toEqual([
      { at: nextFrame(4980 + endPauseMs), reason: "utterance" },
    ]);
    expect(endsWithSentenceMark("ありがとうございます。")).toBe(true);
    expect(endsWithSentenceMark("ございますか?")).toBe(true);
    expect(endsWithSentenceMark("ございます")).toBe(false);
  });

  it("tells a sentence still being said from a finished one", () => {
    expect(looksUnfinishedText("どういう人だっていうふうに言われ")).toBe(true);
    expect(looksUnfinishedText("アルバイトとかがないときって")).toBe(true);
    expect(
      looksUnfinishedText("キャリアプランをお持ちなのかなと思うんですけれども"),
    ).toBe(true);
    expect(looksUnfinishedText("工夫していることとかってございますか?")).toBe(
      false,
    );
    expect(looksUnfinishedText("自己紹介をお願いします。")).toBe(false);
    expect(looksUnfinishedText("教えてください")).toBe(false);
    // 文字がまだ届いていないときは待たない。
    expect(looksUnfinishedText("")).toBe(false);
  });

  it("cuts at once when the speaker changes", () => {
    const committer = new UtteranceCommitter(0);
    // 音声がまだ無ければ、区切らない。
    expect(committer.cut(0)).toBeNull();
    // 相手が話している途中で、自分が話し始めた。
    for (let now = 0; now <= 1500; now += 20) {
      committer.onAudio(true, now + 60, now);
      expect(committer.poll(now)).toBeNull();
    }
    expect(committer.cut(1520)).toBe("switch");
    // 区切ったあとは、次の発話を最初から数える。
    expect(committer.cut(1520)).toBeNull();
    committer.onAudio(true, 1600, 1540);
    expect(committer.poll(1540)).toBeNull();
    expect(committer.poll(1540 + endPauseMs + sendMarginMs)).toBe("utterance");
  });

  it("flushes silence at intervals and never commits without audio", () => {
    const { idleCommitMs } = utteranceCommitTuning;
    const commits = simulate(() => false, idleCommitMs * 2 + 1000);
    expect(commits).toEqual([
      { at: idleCommitMs, reason: "idle" },
      { at: idleCommitMs * 2, reason: "idle" },
    ]);

    const idle = new UtteranceCommitter(0);
    expect(idle.poll(60_000)).toBeNull();
  });
});
