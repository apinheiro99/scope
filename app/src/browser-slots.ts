// src/browser-slots.ts — the host safety ceiling for retrieval browsers (ADR-0093 decision 3: added once resource pressure was measured).
// Worker-class maxima say how much work may run; this says how many browsers the host can carry. API and plain HTTP stages never wait here.
import { availableParallelism } from "node:os";

/** A headless Firefox/WebKit rendering a page keeps several processes busy: one browser per this many cores. */
const CORES_PER_BROWSER = 4;

export const browserSlotsFor = (cores: number): number => Math.max(1, Math.floor(cores / CORES_PER_BROWSER));

/** FIFO counting semaphore. */
export class BrowserSlots {
  private free: number;
  private readonly waiting: (() => void)[] = [];

  constructor(size: number) { this.free = size; }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((resume) => this.waiting.push(resume));
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next(); // the slot passes straight to the oldest waiter
      else this.free++;
    }
  }
}

/** Shared by every worker of this process. */
export const hostBrowserSlots = new BrowserSlots(browserSlotsFor(availableParallelism()));
