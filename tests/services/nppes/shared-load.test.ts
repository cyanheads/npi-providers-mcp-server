/**
 * @fileoverview Exercise how callers share, outlive, cancel and time out one upstream load.
 * @module tests/services/nppes/shared-load.test
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOAD_ABANDONED, LOAD_TIMED_OUT, SharedLoad } from '@/services/nppes/shared-load.js';

const live = new AbortController().signal;
const cancelled = () => new DOMException('Caller cancelled', 'AbortError');

/** A load that settles when told to, or with the abort reason of its own signal. */
function stalled(limitMs = 1000) {
  const upstream = Promise.withResolvers<unknown>();
  let loadSignal: AbortSignal | undefined;
  const load = new SharedLoad<unknown>(limitMs, async (signal, log) => {
    loadSignal = signal;
    signal.addEventListener('abort', () => upstream.resolve(signal.reason));
    const result = await upstream.promise;
    if (signal.reason !== LOAD_ABANDONED) log.warning('settled', { result: String(result) });
    return result;
  });
  return { load, resolve: upstream.resolve, signal: () => loadSignal as AbortSignal };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('shared load (#81)', () => {
  it('gives every caller the one result and closes once settled', async () => {
    const { load, resolve } = stalled();
    const waits = [load.wait(live), load.wait(live, 500), load.wait(live)];
    expect(load.joinable).toBe(true);
    resolve('done');
    expect(await Promise.all(waits)).toEqual(['done', 'done', 'done']);
    expect(load.joinable).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ends only the caller whose own time runs out', async () => {
    const { load, resolve, signal } = stalled();
    const short = load.wait(live, 100);
    const long = load.wait(live);
    await vi.advanceTimersByTimeAsync(100);
    expect(await short).toBeUndefined();
    expect(signal().aborted).toBe(false);
    resolve('done');
    expect(await long).toBe('done');
  });

  it('ends only the caller who cancels, with that caller’s reason', async () => {
    const { load, resolve, signal } = stalled();
    const caller = new AbortController();
    const reason = cancelled();
    const leaving = load.wait(caller.signal);
    const staying = load.wait(live);
    caller.abort(reason);
    await expect(leaving).rejects.toBe(reason);
    expect(signal().aborted).toBe(false);
    resolve('done');
    expect(await staying).toBe('done');
  });

  it('stops when the last caller leaves, and takes nobody new', async () => {
    const { load, signal } = stalled();
    const caller = new AbortController();
    const warning = vi.fn();
    const first = load.wait(live, 100, { warning });
    const last = load.wait(caller.signal, undefined, { warning });
    await vi.advanceTimersByTimeAsync(100);
    await first;
    expect(load.joinable).toBe(true);
    caller.abort(cancelled());
    await expect(last).rejects.toThrow('Caller cancelled');
    expect(load.joinable).toBe(false);
    expect(signal().reason).toBe(LOAD_ABANDONED);
    await vi.advanceTimersByTimeAsync(2000);
    expect(warning).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops at its own limit however long its callers would wait', async () => {
    const { load, signal } = stalled(1000);
    const wait = load.wait(live, 5000);
    await vi.advanceTimersByTimeAsync(999);
    expect(signal().aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await wait).toBe(LOAD_TIMED_OUT);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('logs through one caller who is still waiting', async () => {
    const { load, resolve } = stalled();
    const [gone, second, third] = [vi.fn(), vi.fn(), vi.fn()];
    const leaving = load.wait(live, 10, { warning: gone });
    const waits = [
      load.wait(live, undefined, { warning: second }),
      load.wait(live, undefined, { warning: third }),
    ];
    await vi.advanceTimersByTimeAsync(10);
    await leaving;
    resolve('done');
    await Promise.all(waits);
    expect(gone).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledExactlyOnceWith('settled', { result: 'done' });
    expect(third).not.toHaveBeenCalled();
  });
});
