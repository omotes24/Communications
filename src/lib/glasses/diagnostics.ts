/**
 * グラス面接の診断記録。
 *
 * 実機でしか分からないこと（音声の届き方、話者の判定、区切りの出方、文字起こしの中身、
 * 質問から回答案までの所要時間）を、サーバーのファイルに 1 行ずつ残す。
 * サーバーで GLASSES_DIAGNOSTICS=true のときだけ動き、音声そのものは送らない。
 */

type DiagnosticEvent = Record<string, unknown> & { type: string; at: number };

const flushIntervalMs = 4000;
const maxEventsPerFlush = 200;
const maxQueuedEvents = 2000;

function createSessionId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export class GlassesDiagnostics {
  private readonly sessionId = createSessionId();
  private queue: DiagnosticEvent[] = [];
  private timer: number | null = null;

  constructor(readonly enabled: boolean) {}

  log(type: string, data: Record<string, unknown> = {}): void {
    if (!this.enabled) {
      return;
    }
    if (this.queue.length >= maxQueuedEvents) {
      this.queue.shift();
    }
    this.queue.push({ ...data, type, at: Date.now() });
    if (this.timer === null) {
      this.timer = window.setInterval(() => this.flush(), flushIntervalMs);
    }
  }

  /** たまっている記録を送る。送れなくても面接の進行には影響させない。 */
  flush(): void {
    if (!this.enabled || this.queue.length === 0) {
      return;
    }
    const events = this.queue.splice(0, maxEventsPerFlush);
    void fetch("/api/glasses-diagnostics", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: this.sessionId, events }),
      keepalive: true,
    }).catch(() => undefined);
  }

  dispose(): void {
    this.flush();
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
  }
}

/** 一定時間ぶんの音声フレームの統計。5 秒ごとにまとめて診断記録へ流す。 */
export class AudioStats {
  private frames = 0;
  private seconds = 0;
  private roles = { self: 0, other: 0, unknown: 0 };
  private speechFrames = 0;
  private levels: number[] = [];
  private minBytes = Number.POSITIVE_INFINITY;
  private maxBytes = 0;
  private lastArrivalMs: number | null = null;
  private maxGapMs = 0;
  private gapSumMs = 0;
  private gaps = 0;
  private commits: Record<string, number> = {};
  private ownFrames = 0;
  // フレームごとの音量（1 万倍の整数）、話者の判定、声の検出の結果。声の検出の設定を
  // 実機の値で確かめ直すために残す。
  private levelTrace: number[] = [];
  private roleTrace = "";
  private markTrace = "";

  frame(
    role: "self" | "other" | "unknown",
    bytes: number,
    seconds: number,
    level: number,
    speech: boolean,
    nowMs: number,
    own = false,
  ): void {
    this.frames += 1;
    this.seconds += seconds;
    this.roles[role] += 1;
    if (speech) {
      this.speechFrames += 1;
    }
    if (own) {
      this.ownFrames += 1;
    }
    if (this.levelTrace.length < 240) {
      this.levelTrace.push(Math.round(level * 10_000));
      this.roleTrace += role[0];
      // O: 本人が話している、v: 声あり、.: 声なし。
      this.markTrace += own ? "O" : speech ? "v" : ".";
    }
    if (this.levels.length < 4000) {
      this.levels.push(level);
    }
    this.minBytes = Math.min(this.minBytes, bytes);
    this.maxBytes = Math.max(this.maxBytes, bytes);
    if (this.lastArrivalMs !== null) {
      const gap = nowMs - this.lastArrivalMs;
      this.maxGapMs = Math.max(this.maxGapMs, gap);
      this.gapSumMs += gap;
      this.gaps += 1;
    }
    this.lastArrivalMs = nowMs;
  }

  commit(stream: string, reason: string): void {
    const key = `${stream}:${reason}`;
    this.commits[key] = (this.commits[key] ?? 0) + 1;
  }

  /** いままでの統計を返し、数え直す。フレームが 1 つも無ければ null。 */
  take(): Record<string, unknown> | null {
    if (this.frames === 0 && Object.keys(this.commits).length === 0) {
      return null;
    }
    const sorted = this.levels.slice().sort((left, right) => left - right);
    const at = (ratio: number) =>
      sorted.length === 0
        ? 0
        : Number(
            sorted[
              Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))
            ].toFixed(5),
          );
    const summary = {
      frames: this.frames,
      seconds: Number(this.seconds.toFixed(2)),
      roles: { ...this.roles },
      speechFrames: this.speechFrames,
      ownFrames: this.ownFrames,
      level: { p10: at(0.1), p50: at(0.5), p90: at(0.9), max: at(1) },
      bytes: {
        min: Number.isFinite(this.minBytes) ? this.minBytes : 0,
        max: this.maxBytes,
      },
      gapMs: {
        avg: this.gaps ? Math.round(this.gapSumMs / this.gaps) : 0,
        max: Math.round(this.maxGapMs),
      },
      commits: { ...this.commits },
      trace: {
        level: this.levelTrace,
        role: this.roleTrace,
        mark: this.markTrace,
      },
    };
    this.ownFrames = 0;
    this.levelTrace = [];
    this.roleTrace = "";
    this.markTrace = "";
    this.frames = 0;
    this.seconds = 0;
    this.roles = { self: 0, other: 0, unknown: 0 };
    this.speechFrames = 0;
    this.levels = [];
    this.minBytes = Number.POSITIVE_INFINITY;
    this.maxBytes = 0;
    this.maxGapMs = 0;
    this.gapSumMs = 0;
    this.gaps = 0;
    this.commits = {};
    return summary;
  }
}
