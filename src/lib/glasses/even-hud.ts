import type { EvenAppBridge, EvenHubEvent } from "@evenrealities/even_hub_sdk";

import { hudRegions, type HudFrame } from "@/lib/glasses/hud-view";

type EvenHubSdk = typeof import("@evenrealities/even_hub_sdk");

export type HudGesture = "press" | "doublePress" | "next" | "prev";
export type HudLifecycle = "foreground" | "background" | "exit";
export type GlassesSpeakerRole = "self" | "other" | "unknown";
/** 音声を拾うマイク。スマホのマイクでは、話者の判定は届かない。 */
export type GlassesMicSource = "glasses" | "phone";
export type GlassesAudioFrame = {
  pcm: Uint8Array;
  speakerRole: GlassesSpeakerRole;
};

type RegionKey = keyof typeof hudRegions;

const regionKeys: RegionKey[] = ["status", "body", "footer"];
const hostDetectTimeoutMs = 1500;
const bridgeReadyTimeoutMs = 8000;
const minRenderIntervalMs = 220;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function hasEvenAppHost(): boolean {
  const host = (
    window as unknown as {
      flutter_inappwebview?: { callHandler?: unknown };
    }
  ).flutter_inappwebview;
  return typeof host?.callHandler === "function";
}

/** Even Realities アプリの WebView の中で動いているかを、少し待って確かめる。 */
export async function detectEvenAppHost(): Promise<boolean> {
  const deadline = Date.now() + hostDetectTimeoutMs;
  while (Date.now() < deadline) {
    if (hasEvenAppHost()) {
      return true;
    }
    await sleep(100);
  }
  return hasEvenAppHost();
}

let audioLogFilterInstalled = false;

/**
 * SDK はマイクの音声フレームが届くたびに、中身ごと console.log する（1 秒に数十回）。
 * 開発サーバーはブラウザのログを Mac へ転送するので、そのままだとスマホが重くなる。
 * 音声フレームのログだけを捨て、タッチ操作などほかのログは残す。
 */
function installAudioLogFilter(): void {
  if (audioLogFilterInstalled) {
    return;
  }
  audioLogFilterInstalled = true;
  const original = console.log.bind(console);
  console.log = (...args: unknown[]) => {
    const [label, payload] = args;
    if (
      typeof label === "string" &&
      label.startsWith("[EvenAppBridge] EvenHub event") &&
      (label.includes("audioEvent") ||
        (typeof payload === "object" &&
          payload !== null &&
          "audioEvent" in payload))
    ) {
      return;
    }
    original(...args);
  };
}

/** 画面側の処理で例外が出ても、SDK のイベント処理まで巻き込まない。 */
function safeCall<T>(listener: (value: T) => void, value: T): void {
  try {
    listener(value);
  } catch (error) {
    console.warn("[Yell for You] グラスのイベント処理に失敗しました", error);
  }
}

// 空文字は送信時に落とされて「変更なし」扱いになるおそれがあるので、空白 1 つにする。
function toWireText(text: string): string {
  return text.length > 0 ? text : " ";
}

/**
 * Even G2 の表示・マイク・タッチ操作をまとめた薄いラッパー。
 * 表示はテキスト領域 3 つ（状態/本文/操作）だけで、更新は変わった領域にだけ送る。
 */
export class EvenHud {
  private readonly sent = new Map<RegionKey, string>();
  private pendingFrame: HudFrame | null = null;
  private flushing = false;
  private mounted = false;
  private disposed = false;
  private unsubscribe: (() => void) | null = null;
  private readonly gestureListeners = new Set<(gesture: HudGesture) => void>();
  private readonly audioListeners = new Set<
    (frame: GlassesAudioFrame) => void
  >();
  private readonly lifecycleListeners = new Set<
    (event: HudLifecycle) => void
  >();

  private constructor(
    private readonly sdk: EvenHubSdk,
    private readonly bridge: EvenAppBridge,
  ) {}

  /** Even アプリの外（ふつうのブラウザ）では null を返す。 */
  static async connect(): Promise<EvenHud | null> {
    if (!(await detectEvenAppHost())) {
      return null;
    }
    installAudioLogFilter();
    // SDK は読み込むだけでタイマーに手を入れるので、Even アプリの中でだけ読み込む。
    const sdk = await import("@evenrealities/even_hub_sdk");
    const bridge = await Promise.race([
      sdk.waitForEvenAppBridge(),
      sleep(bridgeReadyTimeoutMs).then(() => null),
    ]);
    if (!bridge) {
      throw new Error("Even アプリとの接続がタイムアウトしました");
    }
    const hud = new EvenHud(sdk, bridge);
    hud.unsubscribe = bridge.onEvenHubEvent((event) => hud.handleEvent(event));
    return hud;
  }

  onGesture(listener: (gesture: HudGesture) => void): () => void {
    this.gestureListeners.add(listener);
    return () => this.gestureListeners.delete(listener);
  }

  onAudio(listener: (frame: GlassesAudioFrame) => void): () => void {
    this.audioListeners.add(listener);
    return () => this.audioListeners.delete(listener);
  }

  onLifecycle(listener: (event: HudLifecycle) => void): () => void {
    this.lifecycleListeners.add(listener);
    return () => this.lifecycleListeners.delete(listener);
  }

  private buildTextObjects(frame: HudFrame) {
    return regionKeys.map(
      (key) =>
        new this.sdk.TextContainerProperty({
          ...hudRegions[key],
          borderWidth: 0,
          content: toWireText(frame[key]),
          // タッチ操作を受け取る領域は 1 つだけ。
          isEventCapture: key === "body" ? 1 : 0,
        }),
    );
  }

  /** 最初の 1 回だけページを作る。2 回目以降は作り直し（rebuild）になる。 */
  async mount(frame: HudFrame): Promise<void> {
    if (this.disposed) {
      return;
    }
    const textObject = this.buildTextObjects(frame);
    let ok = false;
    if (!this.mounted) {
      const result = await this.bridge.createStartUpPageContainer(
        new this.sdk.CreateStartUpPageContainer({
          containerTotalNum: textObject.length,
          textObject,
        }),
      );
      ok = result === this.sdk.StartUpPageCreateResult.success;
    }
    if (!ok) {
      // すでにページがある（再読み込み後など）場合はこちらで描き直す。
      ok = await this.bridge.rebuildPageContainer(
        new this.sdk.RebuildPageContainer({
          containerTotalNum: textObject.length,
          textObject,
        }),
      );
    }
    if (!ok) {
      throw new Error("グラスの画面を作成できませんでした");
    }
    this.mounted = true;
    regionKeys.forEach((key) => this.sent.set(key, toWireText(frame[key])));
  }

  /** 最新のフレームだけを、間隔を空けて送る。途中のフレームは捨ててよい。 */
  render(frame: HudFrame): void {
    if (this.disposed || !this.mounted) {
      return;
    }
    this.pendingFrame = frame;
    void this.flush();
  }

  private async flush(): Promise<void> {
    if (this.flushing) {
      return;
    }
    this.flushing = true;
    try {
      while (this.pendingFrame && !this.disposed) {
        const frame = this.pendingFrame;
        this.pendingFrame = null;
        let changed = false;
        for (const key of regionKeys) {
          const content = toWireText(frame[key]);
          if (this.sent.get(key) === content) {
            continue;
          }
          const ok = await this.bridge
            .textContainerUpgrade(
              new this.sdk.TextContainerUpgrade({
                containerID: hudRegions[key].containerID,
                containerName: hudRegions[key].containerName,
                content,
              }),
            )
            .catch(() => false);
          if (ok) {
            this.sent.set(key, content);
            changed = true;
          }
        }
        if (changed) {
          await sleep(minRenderIntervalMs);
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  /** マイクを開閉する。グラスのマイクは、ページを作ったあとでないと開けない。 */
  async setMicrophone(
    open: boolean,
    source: GlassesMicSource = "glasses",
  ): Promise<boolean> {
    if (this.disposed) {
      return false;
    }
    return open
      ? this.bridge.audioControl(
          true,
          source === "phone"
            ? this.sdk.AudioInputSource.Phone
            : this.sdk.AudioInputSource.Glasses,
        )
      : this.bridge.audioControl(false);
  }

  /** 終了確認のダイアログをグラスに出す（黙って閉じない）。 */
  async requestExit(): Promise<void> {
    await this.bridge.shutDownPageContainer(1).catch(() => false);
  }

  private emitGesture(gesture: HudGesture): void {
    this.gestureListeners.forEach((listener) => safeCall(listener, gesture));
  }

  private emitLifecycle(event: HudLifecycle): void {
    this.lifecycleListeners.forEach((listener) => safeCall(listener, event));
  }

  private handleEvent(event: EvenHubEvent): void {
    if (event.audioEvent) {
      const audio = event.audioEvent;
      const role = audio.speakerRole;
      const frame: GlassesAudioFrame = {
        pcm: audio.audioPcm,
        speakerRole:
          role === this.sdk.AudioSpeakerRole.Self
            ? "self"
            : role === this.sdk.AudioSpeakerRole.Other
              ? "other"
              : "unknown",
      };
      this.audioListeners.forEach((listener) => safeCall(listener, frame));
      return;
    }

    const input = event.textEvent ?? event.sysEvent ?? event.listEvent;
    if (!input) {
      return;
    }
    if (event.sysEvent?.imuData) {
      return;
    }
    const types = this.sdk.OsEventTypeList;
    // CLICK_EVENT は値が 0 のため、送信時に項目ごと落ちて undefined で届くことがある。
    const type = input.eventType ?? types.CLICK_EVENT;
    switch (type) {
      case types.CLICK_EVENT:
        this.emitGesture("press");
        break;
      case types.DOUBLE_CLICK_EVENT:
        this.emitGesture("doublePress");
        break;
      case types.SCROLL_BOTTOM_EVENT:
        this.emitGesture("next");
        break;
      case types.SCROLL_TOP_EVENT:
        this.emitGesture("prev");
        break;
      case types.FOREGROUND_ENTER_EVENT:
        this.emitLifecycle("foreground");
        break;
      case types.FOREGROUND_EXIT_EVENT:
        this.emitLifecycle("background");
        break;
      case types.ABNORMAL_EXIT_EVENT:
      case types.SYSTEM_EXIT_EVENT:
        this.emitLifecycle("exit");
        break;
      default:
        break;
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.gestureListeners.clear();
    this.audioListeners.clear();
    this.lifecycleListeners.clear();
    await this.bridge.audioControl(false).catch(() => false);
  }
}
