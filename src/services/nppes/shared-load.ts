/**
 * @fileoverview One upstream load that every caller who needs it waits on, each under its own time.
 * @module services/nppes/shared-load
 */
import type { Context } from '@cyanheads/mcp-ts-core';

/** The part of a request's logger a load reports its failures through. */
export type LoadLogger = Pick<Context['log'], 'warning'>;

/** The load's signal aborts with this when its own time limit passes. */
export const LOAD_TIMED_OUT = Symbol('load-timed-out');
/** The load's signal aborts with this when the last caller has left. Not an upstream failure. */
export const LOAD_ABANDONED = Symbol('load-abandoned');

/**
 * Starts `run` at once and shares its result. A caller's cancellation or shorter budget ends only
 * that caller's wait; the load stops when nobody is left waiting or its own limit passes. `run`
 * settles its own failures into its result: with every caller gone, nothing would catch a rejection.
 */
export class SharedLoad<T> {
  private readonly controller = new AbortController();
  private readonly loggers = new Set<LoadLogger>();
  private readonly result: Promise<T>;
  private pending = true;
  private waiters = 0;

  constructor(limitMs: number, run: (signal: AbortSignal, log: LoadLogger) => Promise<T>) {
    const timer = setTimeout(() => this.controller.abort(LOAD_TIMED_OUT), limitMs);
    // A logger belongs to its request, so a failure goes to a caller who is still waiting.
    const log: LoadLogger = {
      warning: (...entry) => {
        const [waiting] = this.loggers;
        waiting?.warning(...entry);
      },
    };
    this.result = run(this.controller.signal, log).finally(() => {
      clearTimeout(timer);
      this.pending = false;
    });
  }

  /** Whether a new caller can still join. A settled or abandoned load needs a fresh one. */
  get joinable(): boolean {
    return this.pending;
  }

  /** The load's result, or `undefined` once `waitMs` passes. Rejects with `signal`'s reason. */
  async wait(signal: AbortSignal, waitMs?: number, log?: LoadLogger): Promise<T | undefined> {
    const stop = Promise.withResolvers<undefined>();
    const abort = () => stop.reject(signal.reason);
    const timer =
      waitMs === undefined ? undefined : setTimeout(() => stop.resolve(undefined), waitMs);
    signal.addEventListener('abort', abort, { once: true });
    if (log) this.loggers.add(log);
    this.waiters++;
    try {
      return await Promise.race([this.result, stop.promise]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (log) this.loggers.delete(log);
      if (--this.waiters === 0 && this.pending) {
        this.pending = false;
        this.controller.abort(LOAD_ABANDONED);
      }
    }
  }
}
