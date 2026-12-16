import {
  GLASSES_PCM_SAMPLE_RATE,
  LinearResampler,
  pcm16BytesToFloat32,
  rmsLevel,
} from "@/lib/glasses/pcm";

type AudioContextConstructor = typeof AudioContext;

// 届いた音声を少しためてから流す。フレームはまとまって届いたり間が空いたりするので、
// ためが短いと途中で途切れて、認識の精度が落ちる。
const scheduleLeadSeconds = 0.12;
const maxQueueAheadSeconds = 1.5;
// ためがこれより増えたら、無音のフレームを間引いて追いつく（声のフレームは間引かない）。
const trimQueueAheadSeconds = 0.4;
const trimSilenceLevel = 0.002;

/**
 * グラスから届く PCM のかたまりを、ブラウザの MediaStream に変える。
 *
 * Even アプリの WebView では getUserMedia が使えず、音声は SDK のイベントで
 * PCM として届く。WebRTC の文字起こし（useRealtimeTranscription）は MediaStream を
 * 受け取るので、Web Audio で「届いた順に再生する仮想マイク」を作って渡す。
 * 再生先は MediaStream だけで、スマホのスピーカーからは音を出さない。
 *
 * これは予備の経路。iOS は、アプリが前面でなくなると Web Audio を止める（時計も進まない）
 * ので、画面を消したり別のアプリに切り替えたりすると音声が届かなくなる。ふだんは
 * WebSocket で直接送る（realtime-socket.ts）。
 */
export class PcmMediaStreamBridge {
  private readonly stream: MediaStream;
  private readonly context: AudioContext;
  private readonly destination: MediaStreamAudioDestinationNode;
  private readonly resampler: LinearResampler;
  private nextStartTime = 0;
  private carry: number | null = null;
  private closed = false;
  private underrunCount = 0;
  private overrunCount = 0;
  private trimmedCount = 0;
  private stalledCount = 0;

  constructor() {
    const Constructor: AudioContextConstructor | undefined =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: AudioContextConstructor })
        .webkitAudioContext;
    if (!Constructor) {
      throw new Error("この環境は音声処理（Web Audio）に対応していません");
    }
    this.context = new Constructor();
    if (typeof this.context.createMediaStreamDestination !== "function") {
      void this.context.close();
      throw new Error("この環境は音声ストリームの生成に対応していません");
    }
    this.destination = this.context.createMediaStreamDestination();
    this.stream = this.destination.stream;
    this.resampler = new LinearResampler(
      GLASSES_PCM_SAMPLE_RATE,
      this.context.sampleRate,
    );
  }

  /**
   * 文字起こしに渡すストリームを作る。渡した先がトラックを止めても、
   * 元のトラックは生きたままなので、一時停止のあと作り直せる。
   */
  createStream(): MediaStream {
    return new MediaStream(
      this.stream.getAudioTracks().map((track) => track.clone()),
    );
  }

  /**
   * ユーザー操作（開始ボタン）の中で呼ぶ。iOS はこれがないと音声処理が始まらない。
   * 前面に戻ったときにも呼ぶ（裏に回ったときに止められた音声処理を起こし直す）。
   */
  async resume(): Promise<void> {
    if (!this.closed && this.context.state !== "running") {
      await this.context.resume();
    }
  }

  /**
   * PCM16 のフレームを流し込む。silent のときは同じ長さの無音を流す
   * （時間の進みを保ったまま、その区間の音声だけを認識に渡さない）。
   * 戻り値はそのフレームの音量（0..1）。
   */
  push(bytes: Uint8Array, options: { silent?: boolean } = {}): number {
    if (this.closed || bytes.length === 0) {
      return 0;
    }
    const decoded = pcm16BytesToFloat32(bytes, this.carry);
    this.carry = decoded.carry;
    if (decoded.samples.length === 0) {
      return 0;
    }
    const level = rmsLevel(decoded.samples);
    const silent = Boolean(options.silent);
    if (this.context.state !== "running") {
      // 音声処理が止められている。止まっているあいだは流せないので、起こし直しを試みる。
      this.stalledCount += 1;
      void this.context.resume().catch(() => undefined);
    }
    if (
      (silent || level < trimSilenceLevel) &&
      this.pendingSeconds() > trimQueueAheadSeconds
    ) {
      // 届くのが遅れたあとは音声がたまり、そのぶん文字起こしが遅れる。無音の区間で取り戻す。
      this.trimmedCount += 1;
      return level;
    }
    const source = silent
      ? new Float32Array(decoded.samples.length)
      : decoded.samples;
    const samples = this.resampler.process(source);
    if (samples.length === 0) {
      return level;
    }
    const buffer = this.context.createBuffer(
      1,
      samples.length,
      this.context.sampleRate,
    );
    buffer.getChannelData(0).set(samples);

    const now = this.context.currentTime;
    if (this.nextStartTime > now + maxQueueAheadSeconds) {
      // 溜まりすぎ。流し終えていない音に重ねると聞き取れなくなるので、このフレームは捨てる。
      this.overrunCount += 1;
      return level;
    }
    if (this.nextStartTime < now) {
      // 初回、または流す音が尽きた（届くのが遅れた）。少しためてから流し直す。
      if (this.nextStartTime > 0) {
        this.underrunCount += 1;
      }
      this.nextStartTime = now + scheduleLeadSeconds;
    }
    const node = this.context.createBufferSource();
    node.buffer = buffer;
    node.connect(this.destination);
    node.start(this.nextStartTime);
    this.nextStartTime += buffer.duration;
    return level;
  }

  /** ストリームに流し終えていない音声の長さ（秒）。確定を送るタイミングの計算に使う。 */
  pendingSeconds(): number {
    return this.closed
      ? 0
      : Math.max(0, this.nextStartTime - this.context.currentTime);
  }

  /**
   * 途切れた回数、溜まりすぎて捨てたフレームの数、間引いた無音フレームの数、
   * 音声処理が止められているあいだに届いたフレームの数。診断用。
   */
  stats(): {
    underruns: number;
    overruns: number;
    trimmed: number;
    stalled: number;
    state: string;
  } {
    return {
      underruns: this.underrunCount,
      overruns: this.overrunCount,
      trimmed: this.trimmedCount,
      stalled: this.stalledCount,
      state: this.closed ? "closed" : this.context.state,
    };
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.stream.getTracks().forEach((track) => track.stop());
    if (this.context.state !== "closed") {
      await this.context.close().catch(() => undefined);
    }
  }
}
