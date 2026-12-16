/**
 * 音声ストリームの音量を、一定の長さ（50 ミリ秒）ごとに測って知らせる。
 *
 * 話の切れ目で文字起こしを確定するために使う（voice-activity.ts）。測るのは AudioWorklet
 * の中（音声用のスレッド）。面接中はビデオ通話のタブを前に出していて、この画面は裏に回る
 * ことが多い。裏に回った画面のタイマーは 1 秒ごとに間引かれるが、ここからの通知は間引かれない。
 */

/** 音量を知らせる間隔（秒）。 */
export const levelFrameSeconds = 0.05;

const processorName = "yfy-level-meter";

/** AudioWorklet の中で動くコード。複数チャンネルは平均して 1 つの音量にする。 */
const workletSource = `
class LevelMeterProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.sum = 0;
    this.count = 0;
    this.frame = Math.max(1, Math.round(sampleRate * ${levelFrameSeconds}));
  }
  process(inputs) {
    const input = inputs[0];
    const channels = input ? input.length : 0;
    const length = channels > 0 ? input[0].length : 0;
    for (let index = 0; index < length; index += 1) {
      let sample = 0;
      for (let channel = 0; channel < channels; channel += 1) {
        sample += input[channel][index];
      }
      sample /= channels;
      this.sum += sample * sample;
      this.count += 1;
      if (this.count >= this.frame) {
        this.port.postMessage(Math.sqrt(this.sum / this.count));
        this.sum = 0;
        this.count = 0;
      }
    }
    return true;
  }
}
registerProcessor("${processorName}", LevelMeterProcessor);
`;

export type LevelMeter = { stop: () => void };

type AudioContextConstructor = new () => AudioContext;

function getAudioContextConstructor(): AudioContextConstructor | null {
  if (typeof window === "undefined") {
    return null;
  }
  const scope = window as Window & {
    AudioContext?: AudioContextConstructor;
    webkitAudioContext?: AudioContextConstructor;
  };
  return scope.AudioContext ?? scope.webkitAudioContext ?? null;
}

/**
 * 音量の計測を始める。onLevel には、0..1 の RMS と、その区間の長さ（秒）が届く。
 * この環境で測れないとき（AudioWorklet がない、音声トラックがない、など）は null を返す。
 */
export async function startLevelMeter(
  stream: MediaStream,
  onLevel: (rms: number, seconds: number) => void,
): Promise<LevelMeter | null> {
  const AudioContextClass = getAudioContextConstructor();
  if (
    !AudioContextClass ||
    typeof AudioWorkletNode === "undefined" ||
    stream.getAudioTracks().length === 0
  ) {
    return null;
  }

  let context: AudioContext | null = null;
  let moduleUrl: string | null = null;
  try {
    context = new AudioContextClass();
    if (!context.audioWorklet) {
      throw new Error("AudioWorklet に対応していません");
    }
    moduleUrl = URL.createObjectURL(
      new Blob([workletSource], { type: "application/javascript" }),
    );
    await context.audioWorklet.addModule(moduleUrl);
    const source = context.createMediaStreamSource(stream);
    // 出力を持たない（スピーカーへは流さない）。測るだけ。
    const node = new AudioWorkletNode(context, processorName, {
      numberOfInputs: 1,
      numberOfOutputs: 0,
    });
    node.port.onmessage = (event: MessageEvent<unknown>) => {
      if (typeof event.data === "number" && Number.isFinite(event.data)) {
        onLevel(event.data, levelFrameSeconds);
      }
    };
    source.connect(node);
    if (context.state === "suspended") {
      // 終わるのを待たない。利用者の操作がまだ無いと、ブラウザはこの要求を保留にしたまま
      // 返さないことがある。動き出すまで音量は届かない（呼び出し側は届かない間の備えを持つ）。
      void context.resume().catch(() => undefined);
    }

    const running = context;
    return {
      stop: () => {
        node.port.onmessage = null;
        try {
          source.disconnect();
        } catch {
          // すでに外れている。
        }
        void running.close().catch(() => undefined);
      },
    };
  } catch {
    void context?.close().catch(() => undefined);
    return null;
  } finally {
    if (moduleUrl) {
      URL.revokeObjectURL(moduleUrl);
    }
  }
}
