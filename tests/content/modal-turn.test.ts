import { createModalTurnQueue } from '../../src/content/modal-turn';

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

describe('modal turn queue', () => {
  test('with nothing open, a task starts synchronously', () => {
    const turns = createModalTurnQueue();
    let started = false;

    void turns.run(async () => {
      started = true;
    });

    // Not "soon": before `run` returned. A paste review that opens a tick
    // later than it used to is a change to the paste path.
    expect(started).toBe(true);
  });

  test('is busy for as long as the task is pending, and free afterwards', async () => {
    const turns = createModalTurnQueue();
    const dialog = deferred();
    expect(turns.isBusy()).toBe(false);

    const done = turns.run(() => dialog.promise);
    expect(turns.isBusy()).toBe(true);

    dialog.resolve();
    await done;
    expect(turns.isBusy()).toBe(false);
  });

  test('a second task waits until the first has finished, then runs', async () => {
    const turns = createModalTurnQueue();
    const first = deferred();
    const order: string[] = [];

    void turns.run(() => {
      order.push('first opens');
      return first.promise.then(() => {
        order.push('first closes');
      });
    });
    const second = turns.run(async () => {
      order.push('second opens');
      return 'answer';
    });

    await flush();
    expect(order).toEqual(['first opens']);

    first.resolve();
    await expect(second).resolves.toBe('answer');
    expect(order).toEqual(['first opens', 'first closes', 'second opens']);
    await flush();
    expect(turns.isBusy()).toBe(false);
  });

  test('tasks run in the order they asked', async () => {
    const turns = createModalTurnQueue();
    const gate = deferred();
    const order: number[] = [];

    void turns.run(() => gate.promise);
    const waiting = [1, 2, 3].map((n) =>
      turns.run(async () => {
        order.push(n);
      }),
    );
    gate.resolve();
    await Promise.all(waiting);

    expect(order).toEqual([1, 2, 3]);
  });

  test('a task that fails gives the turn back and does not fail the next', async () => {
    const turns = createModalTurnQueue();
    const first = deferred();

    const failing = turns.run(() => first.promise);
    const next = turns.run(async () => 'still runs');
    first.reject(new Error('dialog broke'));

    await expect(failing).rejects.toThrow('dialog broke');
    await expect(next).resolves.toBe('still runs');
    await flush();
    expect(turns.isBusy()).toBe(false);
  });

  test('a task that throws before returning a promise gives the turn back', async () => {
    const turns = createModalTurnQueue();

    await expect(
      turns.run(() => {
        throw new Error('could not mount');
      }),
    ).rejects.toThrow('could not mount');

    expect(turns.isBusy()).toBe(false);
  });

  describe('hold', () => {
    test('takes the turn at once and keeps others waiting until released', async () => {
      const turns = createModalTurnQueue();
      let opened = false;

      const release = turns.hold();
      expect(turns.isBusy()).toBe(true);
      const queued = turns.run(async () => {
        opened = true;
      });
      await flush();
      expect(opened).toBe(false);

      release();
      await queued;
      expect(opened).toBe(true);
      await flush();
      expect(turns.isBusy()).toBe(false);
    });

    test('releasing twice is the same as releasing once', async () => {
      const turns = createModalTurnQueue();
      const release = turns.hold();

      release();
      release();

      expect(turns.isBusy()).toBe(false);
      const other = turns.hold();
      expect(turns.isBusy()).toBe(true);
      other();
      expect(turns.isBusy()).toBe(false);
    });
  });
});
