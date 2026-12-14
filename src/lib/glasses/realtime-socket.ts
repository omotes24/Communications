import {
  GLASSES_PCM_SAMPLE_RATE,
  LinearResampler,
  pcm16BytesToFloat32,
} from "@/lib/glasses/pcm";

/**
 * グラスの音声（PCM）を、WebSocket で文字起こしへ直接送る。
 *
 * 以前は Web Audio で「仮想マイク」を作り、WebRTC で送っていた。iOS は、アプリが前面で
 * なくなると（画面が消える、別のアプリに切り替える）Web Audio を止めるので、そこで音声が
 * 1 フレームも届かなくなり、前面に戻っても復帰しなかった（実機の診断記録で確認）。
 * WebSocket なら、届いた PCM をそのまま送れるので Web Audio に依存しない。接続が切れたら
 * 自動でつなぎ直し、そのあいだの音声はためておいて送り直す。
 */

export const REALTIME_SOCKET_URL =
  "wss://api.openai.com/v1/realtime?intent=transcription";

/** 文字起こしが受け取る PCM のサンプリングレート。 */
const realtimePcmRate = 24_000;

export const realtimeSocketTuning = {
  /** 最初の接続で、セッションの開始を待つ長さ。 */
  connectTimeoutMs: 10_000,
  /** 接続が切れているあいだにためておく音声の上限（秒）。超えたぶんは古いものから捨てる。 */
  maxQueuedSeconds: 20,
  /** これより短い音声しか送っていなければ、確定は出さない（受け付けの下限は 0.1 秒）。 */
  minCommitSeconds: 0.12,
  /**
   * 確定を送ってからこの時間たっても応答がなければ、接続が死んでいるとみなしてつなぎ直す。
   * 応答はふつう 1 秒以内に返る（実測 0.2〜0.9 秒）。
   */
  commitAckTimeoutMs: 5_000,
  /** 送信待ちがこれより溜まったら（回線が詰まっている。音声 8 秒ぶんほど）、つなぎ直す。 */
  maxSocketBufferedBytes: 500_000,
  /**
   * 音声がこれより長く途絶えていたら、端末がこのページを止めていたとみなす。
   * 止まっていたあいだの応答は再開の直後に届くので、応答待ちの時計を数え直す。
   */
  suspendedGapMs: 2_000,
  /** つなぎ直すまでの待ち時間。失敗が続くほど長くする。 */
  reconnectDelaysMs: [300, 1_000, 2_000, 4_000, 8_000],
  /** 利用枠の更新を、期限のどれだけ前に行うか。 */
  renewalLeadMs: 15_000,
  /** 利用枠の更新に失敗したときの、やり直しまでの待ち時間。 */
  renewalRetryMs: 10_000,
} as const;

export type RealtimeSocketStatus =
  | "idle"
  | "connecting"
  | "live"
  | "reconnecting";

export type RealtimeSessionGrant = {
  value?: string;
  provider?: string;
  reservationSeconds?: number;
};

/** ブラウザの WebSocket のうち、ここで使う部分。試験では差し替える。 */
export type RealtimeSocketLike = {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string): void;
  close(): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
};

export type RealtimeSocketOptions<Meta> = {
  /** 文字起こしのセッションを作り、短期の鍵を受け取る。 */
  requestSession: () => Promise<RealtimeSessionGrant>;
  onStatus: (status: RealtimeSocketStatus, error: string | null) => void;
  /** 途中経過。text は、その区切りについていままでに届いた文字のすべて。 */
  onPartial: (itemId: string, text: string) => void;
  /**
   * 確定した文字起こし。meta は commit() に渡した値。つなぎ直しで確定できなかった
   * 区切りは、届いていた途中経過を文字として、meta なしで渡す。
   */
  onFinal: (itemId: string, text: string, meta: Meta | null) => void;
  /** 診断用。接続の状態の変化と、サーバーから返ったエラーの種類。 */
  onLog?: (event: string, data?: Record<string, unknown>) => void;
  createSocket?: (url: string, protocols: string[]) => RealtimeSocketLike;
};

type QueuedEntry<Meta> =
  | { kind: "audio"; audio: string; seconds: number }
  | { kind: "commit"; meta: Meta };

type ServerEvent = {
  type?: string;
  item_id?: string;
  delta?: string;
  transcript?: string;
  error?: { code?: string; message?: string; event_id?: string };
};

const socketOpen = 1;

/** -1..1 の波形を、PCM16（リトルエンディアン）の base64 にする。 */
export function encodePcm16Base64(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  for (let index = 0; index < samples.length; index += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[index]));
    const value = Math.round(clamped * 0x7fff);
    bytes[index * 2] = value & 0xff;
    bytes[index * 2 + 1] = (value >> 8) & 0xff;
  }
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x2000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x2000));
  }
  return btoa(binary);
}

export class RealtimeTranscriptionSocket<Meta = unknown> {
  private socket: RealtimeSocketLike | null = null;
  private status: RealtimeSocketStatus = "idle";
  private stopped = true;
  // 接続を作り直すたびに進める。古い接続から届いたイベントを無視するために使う。
  private generation = 0;
  private ready = false;
  private resampler = new LinearResampler(
    GLASSES_PCM_SAMPLE_RATE,
    realtimePcmRate,
  );
  private carry: number | null = null;
  private queue: QueuedEntry<Meta>[] = [];
  private queuedSeconds = 0;
  // 最後の確定のあとに送った（またはためた）音声の長さ。
  private uncommittedSeconds = 0;
  private pendingCommits: Array<{
    eventId: string;
    meta: Meta;
    sentAtMs: number;
  }> = [];
  private readonly metaByItem = new Map<string, Meta>();
  private readonly partialByItem = new Map<string, string>();
  private eventCounter = 0;
  private lastAppendAtMs = 0;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private renewalTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: RealtimeSocketOptions<Meta>) {}

  /** 接続する。最初の接続に失敗したら例外を投げる（呼び出し側は別の経路に切り替えられる）。 */
  async start(): Promise<void> {
    this.stop();
    this.stopped = false;
    this.setStatus("connecting", null);
    try {
      await this.connect();
    } catch (caught) {
      this.stop();
      throw caught;
    }
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    this.clearTimers();
    this.closeSocket();
    this.resetConnectionState();
    this.queue = [];
    this.queuedSeconds = 0;
    this.uncommittedSeconds = 0;
    this.lastAppendAtMs = 0;
    this.carry = null;
    this.resampler = new LinearResampler(
      GLASSES_PCM_SAMPLE_RATE,
      realtimePcmRate,
    );
    this.setStatus("idle", null);
  }

  /** グラスから届いた PCM16（16kHz）を送る。接続が切れているあいだはためておく。 */
  append(bytes: Uint8Array): void {
    if (this.stopped || bytes.length === 0) {
      return;
    }
    const decoded = pcm16BytesToFloat32(bytes, this.carry);
    this.carry = decoded.carry;
    if (decoded.samples.length === 0) {
      return;
    }
    const samples = this.resampler.process(decoded.samples);
    if (samples.length === 0) {
      return;
    }
    const audio = encodePcm16Base64(samples);
    const seconds = samples.length / realtimePcmRate;
    this.uncommittedSeconds += seconds;
    const now = Date.now();
    if (
      this.lastAppendAtMs > 0 &&
      now - this.lastAppendAtMs > realtimeSocketTuning.suspendedGapMs
    ) {
      for (const pending of this.pendingCommits) {
        pending.sentAtMs = now;
      }
    }
    this.lastAppendAtMs = now;
    if (this.canSend()) {
      this.send({ type: "input_audio_buffer.append", audio });
      this.checkHealth();
    } else {
      this.enqueue({ kind: "audio", audio, seconds });
    }
  }

  /**
   * いままでに送った音声を 1 つの区切りとして確定する。確定した文字起こしは、
   * meta を付けて onFinal に届く。送る音声が無ければ何もせず false を返す。
   */
  commit(meta: Meta): boolean {
    if (
      this.stopped ||
      this.uncommittedSeconds < realtimeSocketTuning.minCommitSeconds
    ) {
      return false;
    }
    this.uncommittedSeconds = 0;
    if (this.canSend()) {
      this.sendCommit(meta);
    } else {
      this.enqueue({ kind: "commit", meta });
    }
    return true;
  }

  /** 前面に戻ったときなどに呼ぶ。接続が切れていれば、待たずにつなぎ直す。 */
  ensureConnected(): void {
    if (this.stopped || this.canSend() || this.status === "connecting") {
      return;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      void this.reconnect();
    }
  }

  /** 診断用。ためている音声の長さと、送信待ちのバイト数。 */
  stats(): { queuedSeconds: number; bufferedBytes: number } {
    return {
      queuedSeconds: Number(this.queuedSeconds.toFixed(2)),
      bufferedBytes: this.socket?.bufferedAmount ?? 0,
    };
  }

  private canSend(): boolean {
    return (
      this.ready &&
      this.socket !== null &&
      this.socket.readyState === socketOpen
    );
  }

  private setStatus(status: RealtimeSocketStatus, error: string | null): void {
    this.status = status;
    this.options.onStatus(status, error);
  }

  private log(event: string, data?: Record<string, unknown>): void {
    this.options.onLog?.(event, data);
  }

  private send(event: Record<string, unknown>): void {
    try {
      this.socket?.send(JSON.stringify(event));
    } catch {
      // 送信の失敗は、接続が切れたときの処理（close）に任せる。
    }
  }

  private sendCommit(meta: Meta): void {
    this.eventCounter += 1;
    const eventId = `commit_${this.eventCounter}`;
    this.pendingCommits.push({ eventId, meta, sentAtMs: Date.now() });
    this.send({ type: "input_audio_buffer.commit", event_id: eventId });
  }

  private enqueue(entry: QueuedEntry<Meta>): void {
    this.queue.push(entry);
    if (entry.kind === "audio") {
      this.queuedSeconds += entry.seconds;
    }
    // 古い音声から捨てる。先頭に残った確定の合図は、対応する音声が無いので一緒に捨てる。
    while (
      this.queuedSeconds > realtimeSocketTuning.maxQueuedSeconds ||
      this.queue[0]?.kind === "commit"
    ) {
      const dropped = this.queue.shift();
      if (!dropped) {
        break;
      }
      if (dropped.kind === "audio") {
        this.queuedSeconds -= dropped.seconds;
      }
    }
  }

  private flushQueue(): void {
    const entries = this.queue;
    this.queue = [];
    this.queuedSeconds = 0;
    for (const entry of entries) {
      if (entry.kind === "audio") {
        this.send({ type: "input_audio_buffer.append", audio: entry.audio });
      } else {
        this.sendCommit(entry.meta);
      }
    }
  }

  private async connect(): Promise<void> {
    this.generation += 1;
    const generation = this.generation;
    const grant = await this.options.requestSession();
    if (this.stopped || generation !== this.generation) {
      return;
    }
    const token = grant.value;
    if (!token || token.startsWith("mock-") || grant.provider === "groq") {
      throw new Error("この設定では文字起こしに直接接続できません");
    }
    this.scheduleRenewal(grant.reservationSeconds);
    const create =
      this.options.createSocket ??
      ((url: string, protocols: string[]) =>
        new WebSocket(url, protocols) as unknown as RealtimeSocketLike);
    // ブラウザの WebSocket はヘッダーを付けられないので、短期の鍵はサブプロトコルで渡す。
    const socket = create(REALTIME_SOCKET_URL, [
      "realtime",
      `openai-insecure-api-key.${token}`,
    ]);
    this.socket = socket;
    this.ready = false;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (error: Error | null) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };
      const timer = setTimeout(() => {
        settle(new Error("文字起こしへの接続が時間切れになりました"));
      }, realtimeSocketTuning.connectTimeoutMs);

      socket.onopen = () => {
        if (generation === this.generation) {
          this.log("socket-open");
        }
      };
      socket.onmessage = (event) => {
        if (generation !== this.generation) {
          return;
        }
        const data = this.parse(event.data);
        if (!data) {
          return;
        }
        if (!this.ready) {
          if (data.type === "error") {
            this.log("socket-error", { code: data.error?.code ?? null });
            settle(new Error("文字起こしのセッションを開始できませんでした"));
            return;
          }
          // 最初のイベント（session.created）が届いたら、送り始めてよい。
          this.ready = true;
          this.reconnectAttempt = 0;
          this.setStatus("live", null);
          this.log("socket-ready", { first: data.type ?? null });
          this.flushQueue();
          settle(null);
        }
        this.handleEvent(data);
      };
      socket.onerror = () => {
        if (generation === this.generation) {
          this.log("socket-error", { code: "transport" });
        }
      };
      socket.onclose = () => {
        if (generation !== this.generation) {
          return;
        }
        if (!settled) {
          settle(new Error("文字起こしに接続できませんでした"));
          return;
        }
        this.handleDisconnect("closed");
      };
    });
  }

  private parse(raw: unknown): ServerEvent | null {
    if (typeof raw !== "string") {
      return null;
    }
    try {
      return JSON.parse(raw) as ServerEvent;
    } catch {
      return null;
    }
  }

  private handleEvent(data: ServerEvent): void {
    const itemId = data.item_id;
    switch (data.type) {
      case "input_audio_buffer.committed": {
        const pending = this.pendingCommits.shift();
        if (pending && itemId) {
          this.metaByItem.set(itemId, pending.meta);
        }
        return;
      }
      case "conversation.item.input_audio_transcription.delta": {
        if (!itemId || !data.delta) {
          return;
        }
        const text = `${this.partialByItem.get(itemId) ?? ""}${data.delta}`;
        this.partialByItem.set(itemId, text);
        this.options.onPartial(itemId, text);
        return;
      }
      case "conversation.item.input_audio_transcription.completed": {
        if (!itemId) {
          return;
        }
        const text = data.transcript ?? this.partialByItem.get(itemId) ?? "";
        this.finishItem(itemId, text);
        return;
      }
      case "conversation.item.input_audio_transcription.failed": {
        if (itemId) {
          this.log("transcription-failed", {
            code: data.error?.code ?? null,
          });
          this.finishItem(itemId, this.partialByItem.get(itemId) ?? "");
        }
        return;
      }
      case "error": {
        const eventId = data.error?.event_id;
        // 短すぎて確定できなかった区切りは、応答待ちから外す。
        this.pendingCommits = this.pendingCommits.filter(
          (pending) => pending.eventId !== eventId,
        );
        this.log("server-error", { code: data.error?.code ?? null });
        return;
      }
      default:
    }
  }

  private finishItem(itemId: string, text: string): void {
    const meta = this.metaByItem.get(itemId) ?? null;
    this.metaByItem.delete(itemId);
    this.partialByItem.delete(itemId);
    this.options.onFinal(itemId, text, meta);
  }

  /** 応答が返らない、送信が詰まっている、といった「生きているように見える死んだ接続」を見つける。 */
  private checkHealth(): void {
    const oldest = this.pendingCommits[0];
    if (
      oldest &&
      Date.now() - oldest.sentAtMs > realtimeSocketTuning.commitAckTimeoutMs
    ) {
      this.handleDisconnect("no-response");
      return;
    }
    if (
      (this.socket?.bufferedAmount ?? 0) >
      realtimeSocketTuning.maxSocketBufferedBytes
    ) {
      this.handleDisconnect("backlog");
    }
  }

  private handleDisconnect(reason: string): void {
    if (this.stopped) {
      return;
    }
    this.log("socket-lost", { reason });
    // 以後、この接続から届くイベントは無視する。
    this.generation += 1;
    this.closeSocket();
    // 確定を待っていた区切りは、届いていた途中経過を文字として渡しておく。
    const partials = [...this.partialByItem.entries()];
    this.resetConnectionState();
    for (const [itemId, text] of partials) {
      this.options.onFinal(itemId, text, null);
    }
    // 切れた接続に送った音声は確定できない。ためてある音声だけを数え直す。
    this.uncommittedSeconds = this.queuedSeconds;
    this.setStatus("reconnecting", "文字起こしにつなぎ直しています…");
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) {
      return;
    }
    const delays = realtimeSocketTuning.reconnectDelaysMs;
    const delay = delays[Math.min(this.reconnectAttempt, delays.length - 1)];
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.reconnect();
    }, delay);
  }

  private async reconnect(): Promise<void> {
    if (this.stopped) {
      return;
    }
    try {
      await this.connect();
    } catch {
      if (this.stopped) {
        return;
      }
      this.generation += 1;
      this.closeSocket();
      this.ready = false;
      this.log("socket-retry", { attempt: this.reconnectAttempt });
      this.scheduleReconnect();
    }
  }

  private scheduleRenewal(reservationSeconds: number | undefined): void {
    if (this.renewalTimer !== null) {
      clearTimeout(this.renewalTimer);
    }
    const reservationMs = Math.max(
      1000,
      Math.floor((reservationSeconds ?? 180) * 1000),
    );
    const leadMs = Math.min(
      realtimeSocketTuning.renewalLeadMs,
      Math.max(1000, Math.floor(reservationMs / 3)),
    );
    this.renewalTimer = setTimeout(
      () => {
        this.renewalTimer = null;
        if (this.stopped) {
          return;
        }
        // 接続はそのままで、利用枠だけを取り直す（WebRTC 版と同じ扱い）。
        void this.options
          .requestSession()
          .then((grant) => {
            if (!this.stopped) {
              this.scheduleRenewal(grant.reservationSeconds);
            }
          })
          .catch(() => {
            if (!this.stopped) {
              this.renewalTimer = setTimeout(() => {
                this.renewalTimer = null;
                this.scheduleRenewal(30);
              }, realtimeSocketTuning.renewalRetryMs);
            }
          });
      },
      Math.max(1000, reservationMs - leadMs),
    );
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.renewalTimer !== null) {
      clearTimeout(this.renewalTimer);
      this.renewalTimer = null;
    }
  }

  private closeSocket(): void {
    const socket = this.socket;
    this.socket = null;
    if (!socket) {
      return;
    }
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try {
      socket.close();
    } catch {
      // すでに閉じている。
    }
  }

  private resetConnectionState(): void {
    this.ready = false;
    this.pendingCommits = [];
    this.metaByItem.clear();
    this.partialByItem.clear();
  }
}
