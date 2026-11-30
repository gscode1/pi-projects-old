// The attach hub (04 §3 `attach.open`): a thread's live output, sanitized once at the source and fanned out to the
// operator-socket streams attached to it. In memory only: output is a view, not state, so it is not stored and a
// projectd restart starts empty. A late attacher gets the last `REPLAY_BYTES` of clean text first.

import { Sanitizer } from "./sanitize.ts";

export const REPLAY_BYTES = 16 * 1024;
/** What one slow attacher may hold unread before the oldest text is dropped (and said so). */
export const QUEUE_BYTES = 256 * 1024;

export class AttachSub {
  private queue = "";
  private dropped = 0;
  private wake: (() => void) | undefined;
  /** @internal */
  constructor(
    private readonly onClose: () => void,
    replay: string,
  ) {
    this.queue = replay;
  }

  /** @internal */
  offer(text: string): void {
    this.queue += text;
    if (this.queue.length > QUEUE_BYTES) {
      const cut = this.queue.length - QUEUE_BYTES;
      this.queue = this.queue.slice(cut);
      this.dropped += cut;
    }
    this.signal();
  }

  /** @internal */
  signal(): void {
    const w = this.wake;
    this.wake = undefined;
    w?.();
  }

  /** Everything unread, and clears it. */
  take(): string {
    const gap = this.dropped === 0 ? "" : `[${this.dropped} characters dropped: reader too slow]\n`;
    const out = gap + this.queue;
    this.queue = "";
    this.dropped = 0;
    return out;
  }

  /** Resolves when text arrives or the hub is poked (a thread may have ended). */
  ready(): Promise<void> {
    if (this.queue !== "") return Promise.resolve();
    return new Promise((resolve) => {
      this.wake = resolve;
    });
  }

  close(): void {
    this.onClose();
    this.signal();
  }
}

interface Feed {
  san: Sanitizer;
  replay: string;
  subs: Set<AttachSub>;
}

export class AttachHub {
  private readonly feeds = new Map<string, Feed>();

  private feed(threadId: string): Feed {
    let f = this.feeds.get(threadId);
    if (f === undefined) {
      f = { san: new Sanitizer(), replay: "", subs: new Set() };
      this.feeds.set(threadId, f);
    }
    return f;
  }

  /** Raw text from a thread's child: cleaned here, then kept and delivered. */
  publish(threadId: string, raw: string): void {
    const f = this.feed(threadId);
    const clean = f.san.push(raw);
    if (clean === "") return;
    f.replay += clean;
    if (f.replay.length > REPLAY_BYTES) f.replay = f.replay.slice(f.replay.length - REPLAY_BYTES);
    for (const s of f.subs) s.offer(clean);
  }

  /** The child's stream ended: an escape sequence it left open must not colour the next run's text. */
  endRun(threadId: string): void {
    const f = this.feeds.get(threadId);
    if (f === undefined) return;
    f.san.reset();
    this.poke(threadId);
  }

  /** Wakes the attachers of a thread so they re-read its state. */
  poke(threadId: string): void {
    for (const s of this.feeds.get(threadId)?.subs ?? []) s.signal();
  }

  subscribe(threadId: string): AttachSub {
    const f = this.feed(threadId);
    const sub: AttachSub = new AttachSub(() => f.subs.delete(sub), f.replay);
    f.subs.add(sub);
    return sub;
  }

  /** Attached streams of a thread (tests and `forget`). */
  subscribers(threadId: string): number {
    return this.feeds.get(threadId)?.subs.size ?? 0;
  }

  /** Drops what a terminal thread left (nobody can attach to it any more). */
  forget(threadId: string): void {
    const f = this.feeds.get(threadId);
    if (f !== undefined && f.subs.size === 0) this.feeds.delete(threadId);
  }
}
