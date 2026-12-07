import { type BaseError, getAppErrorCause } from '@bangle.io/base-utils';
import { describe, expect, it, vi } from 'vitest';
import {
  createEditorSaveCoordinator,
  EditorSaveQueue,
} from '../editor-save-queue';

type Deferred<T> = {
  promise: Promise<T>;
  reject: (reason?: unknown) => void;
  resolve: (value: T | PromiseLike<T>) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve: Deferred<T>['resolve'] | undefined;
  let reject: Deferred<T>['reject'] | undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  if (!resolve || !reject) {
    throw new Error('Unable to create deferred promise');
  }

  return { promise, reject, resolve };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function getFirstEmittedAppError(
  emitAppError: ReturnType<typeof vi.fn<(error: BaseError) => void>>,
) {
  const emittedError = emitAppError.mock.calls[0]?.[0];
  if (!emittedError) {
    throw new Error('Expected an emitted app error');
  }

  return getAppErrorCause(emittedError);
}

describe('EditorSaveQueue', () => {
  it('reports successful writes only after durability, without letting observers fail a save', async () => {
    const coordinator = createEditorSaveCoordinator();
    const saved = vi.fn();
    const unsubscribe = coordinator.subscribeSuccessfulSave(saved);
    coordinator.subscribeSuccessfulSave(() => {
      throw new Error('Observer unavailable');
    });
    const write = createDeferred<void>();
    const errors = vi.fn();
    const queue = new EditorSaveQueue(() => write.promise, errors, coordinator);
    queue.enqueue('workspace:private.md', 'private contents');
    expect(saved).not.toHaveBeenCalled();
    write.resolve();
    await vi.waitFor(() => expect(queue.hasPendingOrFailed()).toBe(false));
    expect(saved.mock.calls).toEqual([[]]);
    expect(errors).not.toHaveBeenCalled();
    unsubscribe();
    queue.enqueue('workspace:private.md', 'new content');
    await vi.waitFor(() => expect(queue.hasPendingOrFailed()).toBe(false));
    expect(saved).toHaveBeenCalledTimes(1);
  });

  it('does not count a failed write as successful activity', async () => {
    const coordinator = createEditorSaveCoordinator();
    const saved = vi.fn();
    coordinator.subscribeSuccessfulSave(saved);
    const errors = vi.fn();
    const queue = new EditorSaveQueue(
      async () => {
        throw new Error('Disk full');
      },
      errors,
      coordinator,
    );
    queue.enqueue('workspace:private.md', 'private contents');
    await vi.waitFor(() => expect(errors).toHaveBeenCalledOnce());
    expect(saved).not.toHaveBeenCalled();
  });

  it('waits for active writes and retains the latest failed Markdown for a remount', async () => {
    const coordinator = createEditorSaveCoordinator();
    const first = createDeferred<void>();
    const second = createDeferred<void>();
    const write = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const queue = new EditorSaveQueue(write, vi.fn(), coordinator);
    const path = 'workspace:note.md';
    queue.enqueue(path, 'older revision');
    const settled = vi.fn();
    const finishing = coordinator.waitForActiveWrites().then(settled);
    expect(queue.getUnsavedMarkdown(path)).toBe('older revision');
    queue.enqueue(path, '');
    expect(queue.getUnsavedMarkdown(path)).toBe('');
    first.resolve();
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    expect(settled).not.toHaveBeenCalled();
    second.reject(new Error('Folder was moved'));
    await finishing;

    const newWriter = vi.fn().mockResolvedValue(undefined);
    const remounted = new EditorSaveQueue(newWriter, vi.fn(), coordinator);
    expect(remounted.getFailedSavePaths()).toEqual([path]);
    expect(remounted.getUnsavedMarkdown(path)).toBe('');
    expect(remounted.retryFailed(path)).toBe(true);
    await coordinator.waitForActiveWrites();
    expect(newWriter).toHaveBeenCalledWith(path, '');
    expect(remounted.getFailedSavePaths()).toEqual([]);
    expect(remounted.getUnsavedMarkdown(path)).toBeUndefined();
  });

  it('notifies subscribers as protection becomes dirty and clean', async () => {
    const write = createDeferred<void>();
    const listener = vi.fn();
    const queue = new EditorSaveQueue(() => write.promise, vi.fn());
    const unsubscribe = queue.subscribe(listener);

    queue.enqueue('workspace:note.md', 'latest');
    expect(queue.hasPendingOrFailed()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    write.resolve();
    await vi.waitFor(() => {
      expect(queue.hasPendingOrFailed()).toBe(false);
    });
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    queue.enqueue('workspace:note.md', 'newer');
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('notifies a path subscriber when that path drains while another remains dirty', async () => {
    const sourceWrite = createDeferred<void>();
    const otherWrite = createDeferred<void>();
    const queue = new EditorSaveQueue(
      (wsPath) =>
        wsPath === 'workspace:source.md'
          ? sourceWrite.promise
          : otherWrite.promise,
      vi.fn(),
    );

    queue.enqueue('workspace:source.md', 'source');
    queue.enqueue('workspace:other.md', 'other');

    const sourceListener = vi.fn();
    const globalListener = vi.fn();
    queue.subscribe(sourceListener, 'workspace:source.md');
    queue.subscribe(globalListener);

    sourceWrite.resolve();
    await vi.waitFor(() => {
      expect(queue.getStatus('workspace:source.md')).toEqual({
        status: 'clean',
      });
    });

    expect(queue.hasPendingOrFailed()).toBe(true);
    expect(sourceListener).toHaveBeenCalledTimes(1);
    expect(globalListener).not.toHaveBeenCalled();

    otherWrite.resolve();
  });

  it('retries an overtaken in-flight save at the relocated path', async () => {
    const oldWrite = createDeferred<void>();
    const writes: Array<{ doc: string; wsPath: string }> = [];
    const emitAppError = vi.fn();
    const queue = new EditorSaveQueue((wsPath, doc) => {
      writes.push({ doc, wsPath });
      return wsPath === 'workspace:old.md'
        ? oldWrite.promise
        : Promise.resolve();
    }, emitAppError);

    queue.enqueue('workspace:old.md', 'latest content');
    queue.relocate('workspace:old.md', 'workspace:new.md');
    oldWrite.reject(new Error('old path disappeared'));

    await vi.waitFor(() => {
      expect(queue.getStatus('workspace:new.md')).toEqual({ status: 'clean' });
    });
    expect(writes).toEqual([
      { doc: 'latest content', wsPath: 'workspace:old.md' },
      { doc: 'latest content', wsPath: 'workspace:new.md' },
    ]);
    expect(queue.getStatus('workspace:old.md')).toEqual({ status: 'clean' });
    expect(emitAppError).not.toHaveBeenCalled();
  });

  it('retires a colliding destination queue and replays source content last', async () => {
    const sourceWrite = createDeferred<void>();
    const destinationWrite = createDeferred<void>();
    const writes: Array<{ doc: string; wsPath: string }> = [];
    const emitAppError = vi.fn();
    const queue = new EditorSaveQueue((wsPath, doc) => {
      writes.push({ doc, wsPath });
      if (wsPath === 'workspace:old.md') {
        return sourceWrite.promise;
      }
      if (doc === 'stale destination content') {
        return destinationWrite.promise;
      }
      return Promise.resolve();
    }, emitAppError);

    queue.enqueue('workspace:old.md', 'latest source content');
    queue.enqueue('workspace:new.md', 'stale destination content');

    expect(() => {
      queue.relocate('workspace:old.md', 'workspace:new.md');
    }).not.toThrow();

    sourceWrite.resolve();
    await flushMicrotasks();
    expect(writes).toHaveLength(2);

    destinationWrite.reject(new Error('destination write lost rename race'));
    await vi.waitFor(() => {
      expect(queue.getStatus('workspace:new.md')).toEqual({ status: 'clean' });
    });

    expect(writes).toEqual([
      { doc: 'latest source content', wsPath: 'workspace:old.md' },
      { doc: 'stale destination content', wsPath: 'workspace:new.md' },
      { doc: 'latest source content', wsPath: 'workspace:new.md' },
    ]);
    expect(queue.getStatus('workspace:old.md')).toEqual({ status: 'clean' });
    expect(emitAppError).not.toHaveBeenCalled();
  });

  it('serializes writes and coalesces rapid edits to the latest pending doc', async () => {
    const firstWrite = createDeferred<void>();
    const writes: Array<{ doc: string; wsPath: string }> = [];
    const writer = vi.fn((wsPath: string, doc: string) => {
      writes.push({ doc, wsPath });
      return writes.length === 1 ? firstWrite.promise : Promise.resolve();
    });
    const emitAppError = vi.fn();
    const queue = new EditorSaveQueue(writer, emitAppError);

    queue.enqueue('workspace:note.md', 'first');
    queue.enqueue('workspace:note.md', 'second');
    queue.enqueue('workspace:note.md', 'third');

    expect(writes).toEqual([{ doc: 'first', wsPath: 'workspace:note.md' }]);
    expect(queue.getStatus('workspace:note.md')).toEqual({
      status: 'pending',
    });

    firstWrite.resolve();
    await flushMicrotasks();

    expect(writes).toEqual([
      { doc: 'first', wsPath: 'workspace:note.md' },
      { doc: 'third', wsPath: 'workspace:note.md' },
    ]);
    expect(emitAppError).not.toHaveBeenCalled();
    expect(queue.getStatus('workspace:note.md')).toEqual({ status: 'clean' });
  });

  it('allows writes for different wsPaths to run independently', async () => {
    const firstWrite = createDeferred<void>();
    const writes: Array<{ doc: string; wsPath: string }> = [];
    const writer = vi.fn((wsPath: string, doc: string) => {
      writes.push({ doc, wsPath });
      return wsPath === 'workspace:first.md'
        ? firstWrite.promise
        : Promise.resolve();
    });
    const queue = new EditorSaveQueue(writer, vi.fn());

    queue.enqueue('workspace:first.md', 'first note');
    queue.enqueue('workspace:second.md', 'second note');
    await flushMicrotasks();

    expect(writes).toEqual([
      { doc: 'first note', wsPath: 'workspace:first.md' },
      { doc: 'second note', wsPath: 'workspace:second.md' },
    ]);
    expect(queue.getStatus('workspace:first.md')).toEqual({
      status: 'pending',
    });
    expect(queue.hasPendingOrFailed('workspace:first.md')).toBe(true);
    expect(queue.getStatus('workspace:second.md')).toEqual({
      status: 'clean',
    });
    expect(queue.hasPendingOrFailed('workspace:second.md')).toBe(false);
    expect(queue.hasPendingOrFailed()).toBe(true);

    firstWrite.resolve();
    await flushMicrotasks();

    expect(queue.getStatus('workspace:first.md')).toEqual({ status: 'clean' });
    expect(queue.hasPendingOrFailed()).toBe(false);
  });

  it('keeps failed status and emits an app error when the latest save fails', async () => {
    const failure = new Error('disk full');
    const writer = vi.fn(async () => {
      throw failure;
    });
    const emitAppError = vi.fn<(error: BaseError) => void>();
    const queue = new EditorSaveQueue(writer, emitAppError);

    queue.enqueue('workspace:note.md', 'content');
    await flushMicrotasks();

    const status = queue.getStatus('workspace:note.md');
    expect(status).toEqual({ error: failure, status: 'failed' });
    expect(emitAppError).toHaveBeenCalledTimes(1);

    const appError = getFirstEmittedAppError(emitAppError);
    expect(appError).toEqual({
      name: 'error::editor:save-failed',
      payload: {
        error: failure,
        wsPath: 'workspace:note.md',
      },
    });
  });

  it('does not emit a stale failure when a later queued doc succeeds', async () => {
    const firstWrite = createDeferred<void>();
    const writes: string[] = [];
    const writer = vi.fn((_: string, doc: string) => {
      writes.push(doc);
      return writes.length === 1 ? firstWrite.promise : Promise.resolve();
    });
    const emitAppError = vi.fn<(error: BaseError) => void>();
    const queue = new EditorSaveQueue(writer, emitAppError);

    queue.enqueue('workspace:note.md', 'first');
    queue.enqueue('workspace:note.md', 'second');
    firstWrite.reject(new Error('temporary failure'));
    await flushMicrotasks();

    expect(writes).toEqual(['first', 'second']);
    expect(queue.getStatus('workspace:note.md')).toEqual({ status: 'clean' });
    expect(emitAppError).not.toHaveBeenCalled();
  });

  it('keeps failed status when the latest queued doc fails', async () => {
    const firstWrite = createDeferred<void>();
    const latestFailure = new Error('latest failed');
    const writes: string[] = [];
    const writer = vi.fn((_: string, doc: string) => {
      writes.push(doc);
      return writes.length === 1
        ? firstWrite.promise
        : Promise.reject(latestFailure);
    });
    const emitAppError = vi.fn<(error: BaseError) => void>();
    const queue = new EditorSaveQueue(writer, emitAppError);

    queue.enqueue('workspace:note.md', 'first');
    queue.enqueue('workspace:note.md', 'latest');
    firstWrite.resolve();
    await flushMicrotasks();

    expect(writes).toEqual(['first', 'latest']);
    expect(queue.getStatus('workspace:note.md')).toEqual({
      error: latestFailure,
      status: 'failed',
    });
    expect(queue.hasPendingOrFailed('workspace:note.md')).toBe(true);
    expect(emitAppError).toHaveBeenCalledTimes(1);
  });

  it('retains the latest failed doc for retry', async () => {
    const failure = new Error('offline');
    const writes: string[] = [];
    const writer = vi.fn((_: string, doc: string) => {
      writes.push(doc);
      return writes.length === 1 ? Promise.reject(failure) : Promise.resolve();
    });
    const emitAppError = vi.fn<(error: BaseError) => void>();
    const queue = new EditorSaveQueue(writer, emitAppError);
    const saveStatusListener = vi.fn();
    queue.subscribe(saveStatusListener);

    queue.enqueue('workspace:note.md', 'unsaved latest body');
    await flushMicrotasks();

    expect(queue.getStatus('workspace:note.md')).toEqual({
      error: failure,
      status: 'failed',
    });
    expect(saveStatusListener).toHaveBeenCalledTimes(1);

    expect(queue.retryFailed('workspace:note.md')).toBe(true);
    expect(queue.getStatus('workspace:note.md')).toEqual({
      status: 'pending',
    });
    expect(saveStatusListener).toHaveBeenCalledTimes(1);
    await flushMicrotasks();

    expect(writes).toEqual(['unsaved latest body', 'unsaved latest body']);
    expect(queue.getStatus('workspace:note.md')).toEqual({ status: 'clean' });
    expect(saveStatusListener).toHaveBeenCalledTimes(2);
  });

  it('replaces a retained failed doc when a newer edit is queued', async () => {
    const failure = new Error('offline');
    const writes: string[] = [];
    const writer = vi.fn((_: string, doc: string) => {
      writes.push(doc);
      return writes.length === 1 ? Promise.reject(failure) : Promise.resolve();
    });
    const queue = new EditorSaveQueue(writer, vi.fn());

    queue.enqueue('workspace:note.md', 'failed body');
    await flushMicrotasks();

    queue.enqueue('workspace:note.md', 'replacement body');
    await flushMicrotasks();

    expect(writes).toEqual(['failed body', 'replacement body']);
    expect(queue.getStatus('workspace:note.md')).toEqual({ status: 'clean' });
    expect(queue.retryFailed('workspace:note.md')).toBe(false);
  });

  it('serializes writes from multiple producers for the same wsPath', async () => {
    const firstWrite = createDeferred<void>();
    const writes: string[] = [];
    const writer = vi.fn((_: string, doc: string) => {
      writes.push(doc);
      return writes.length === 1 ? firstWrite.promise : Promise.resolve();
    });
    const queue = new EditorSaveQueue(writer, vi.fn());

    queue.enqueue('workspace:note.md', 'first editor content');
    queue.enqueue('workspace:note.md', 'second editor content');

    expect(writes).toEqual(['first editor content']);

    firstWrite.resolve();
    await flushMicrotasks();

    expect(writes).toEqual(['first editor content', 'second editor content']);
    expect(queue.getStatus('workspace:note.md')).toEqual({ status: 'clean' });
  });

  it('serializes writes across queue instances that share a coordinator', async () => {
    const firstWrite = createDeferred<void>();
    const coordinator = createEditorSaveCoordinator();
    const writes: Array<{ doc: string; source: string }> = [];
    const firstQueue = new EditorSaveQueue(
      vi.fn((_: string, doc: string) => {
        writes.push({ doc, source: 'first' });
        return firstWrite.promise;
      }),
      vi.fn(),
      coordinator,
    );

    firstQueue.enqueue('workspace:note.md', 'old service content');
    expect(coordinator.hasPendingOrFailedSave('workspace:note.md')).toBe(true);
    expect(coordinator.hasPendingOrFailedSave()).toBe(true);

    const secondQueue = new EditorSaveQueue(
      vi.fn((_: string, doc: string) => {
        writes.push({ doc, source: 'second' });
        return Promise.resolve();
      }),
      vi.fn(),
      coordinator,
    );

    secondQueue.enqueue('workspace:note.md', 'new service content');

    expect(writes).toEqual([{ doc: 'old service content', source: 'first' }]);

    firstWrite.resolve();
    await flushMicrotasks();

    expect(writes).toEqual([
      { doc: 'old service content', source: 'first' },
      { doc: 'new service content', source: 'second' },
    ]);
    expect(secondQueue.getStatus('workspace:note.md')).toEqual({
      status: 'clean',
    });
    expect(coordinator.hasPendingOrFailedSave('workspace:note.md')).toBe(false);
    expect(coordinator.hasPendingOrFailedSave()).toBe(false);
  });

  it('retries a retained failure through the current service graph', async () => {
    const coordinator = createEditorSaveCoordinator();
    const oldFailure = new Error('old service graph unavailable');
    const oldWriter = vi.fn(() => Promise.reject(oldFailure));
    const oldEmitAppError = vi.fn<(error: BaseError) => void>();
    const oldQueue = new EditorSaveQueue(
      oldWriter,
      oldEmitAppError,
      coordinator,
    );

    oldQueue.enqueue('workspace:note.md', 'retained unsaved content');
    await flushMicrotasks();

    expect(oldQueue.getStatus('workspace:note.md')).toEqual({
      error: oldFailure,
      status: 'failed',
    });

    const currentWriter = vi.fn(() => Promise.resolve());
    const currentEmitAppError = vi.fn<(error: BaseError) => void>();
    const currentQueue = new EditorSaveQueue(
      currentWriter,
      currentEmitAppError,
      coordinator,
    );

    // A retry action retained by the previous UI graph still enters through
    // its old queue facade. The coordinator must resolve the new graph's
    // writer when the retained document actually executes.
    expect(oldQueue.retryFailed('workspace:note.md')).toBe(true);
    await flushMicrotasks();

    expect(oldWriter).toHaveBeenCalledTimes(1);
    expect(currentWriter).toHaveBeenCalledWith(
      'workspace:note.md',
      'retained unsaved content',
    );
    expect(currentQueue.getStatus('workspace:note.md')).toEqual({
      status: 'clean',
    });
    expect(currentEmitAppError).not.toHaveBeenCalled();
  });

  it('notifies subscribers across queue instances that share a coordinator', async () => {
    const firstWrite = createDeferred<void>();
    const coordinator = createEditorSaveCoordinator();
    const firstQueue = new EditorSaveQueue(
      vi.fn(() => firstWrite.promise),
      vi.fn(),
      coordinator,
    );

    firstQueue.enqueue('workspace:note.md', 'old service content');

    const secondQueue = new EditorSaveQueue(vi.fn(), vi.fn(), coordinator);
    const secondListener = vi.fn();

    expect(secondQueue.hasPendingOrFailed()).toBe(true);

    const unsubscribe = secondQueue.subscribe(secondListener);
    firstWrite.resolve();

    await vi.waitFor(() => {
      expect(secondQueue.hasPendingOrFailed()).toBe(false);
    });
    expect(secondListener).toHaveBeenCalledTimes(1);

    unsubscribe();
  });

  it('handles synchronously thrown writer errors', async () => {
    const failure = new Error('sync failure');
    const writer = vi.fn(() => {
      throw failure;
    });
    const emitAppError = vi.fn<(error: BaseError) => void>();
    const queue = new EditorSaveQueue(writer, emitAppError);

    queue.enqueue('workspace:note.md', 'content');
    await flushMicrotasks();

    expect(queue.getStatus('workspace:note.md')).toEqual({
      error: failure,
      status: 'failed',
    });
    expect(getFirstEmittedAppError(emitAppError)).toEqual({
      name: 'error::editor:save-failed',
      payload: {
        error: failure,
        wsPath: 'workspace:note.md',
      },
    });
  });

  it('retries every failed save when no path is specified', async () => {
    const writer = vi
      .fn<(wsPath: string, doc: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('first failed'))
      .mockRejectedValueOnce(new Error('second failed'))
      .mockResolvedValue(undefined);
    const queue = new EditorSaveQueue(writer, vi.fn());

    queue.enqueue('workspace:first.md', 'first');
    queue.enqueue('workspace:second.md', 'second');
    await flushMicrotasks();

    expect(queue.retryFailed()).toBe(true);
    await vi.waitFor(() => {
      expect(queue.hasPendingOrFailed()).toBe(false);
    });
    expect(writer).toHaveBeenCalledTimes(4);
  });

  it('wraps non-error writer failures before emitting app errors', async () => {
    const writer = vi.fn(async () => {
      throw 'sync unavailable';
    });
    const emitAppError = vi.fn<(error: BaseError) => void>();
    const queue = new EditorSaveQueue(writer, emitAppError);

    queue.enqueue('workspace:note.md', 'content');
    await flushMicrotasks();

    const status = queue.getStatus('workspace:note.md');
    expect(status.status).toBe('failed');
    if (status.status !== 'failed') {
      throw new Error('Expected failed save status');
    }
    expect(status.error).toBeInstanceOf(Error);
    expect(status.error.message).toBe('sync unavailable');
    expect(emitAppError).toHaveBeenCalledTimes(1);
  });
});
