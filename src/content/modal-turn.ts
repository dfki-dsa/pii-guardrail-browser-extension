/**
 * Privacy Guardrail — one modal at a time
 *
 * A paste review and a file review can both become due in the same moment: a
 * clipboard that carries text and a file, or a file dropped while a paste is
 * still being reviewed. Two dialogs stacked on one page share one keyboard,
 * and a key meant for the one in front must never decide the one behind.
 *
 * Whoever wants to show a dialog takes a turn here first. When nothing else is
 * open the turn is taken synchronously and the dialog opens exactly as it
 * would without this file; otherwise it waits until the dialog in front has
 * been answered.
 */

export interface ModalTurnQueue {
  /** True while a dialog holds the turn or is waiting for it. */
  isBusy(): boolean;
  /**
   * Take the turn now. Only when `isBusy()` is false. Returns the function
   * that gives it back; calling that more than once is harmless.
   */
  hold(): () => void;
  /**
   * Run `task` with the turn held for as long as its promise is pending. When
   * the turn is free `task` starts synchronously, inside this call.
   */
  run<T>(task: () => Promise<T>): Promise<T>;
}

export function createModalTurnQueue(): ModalTurnQueue {
  /** Settles when every turn taken or queued so far has been given back. */
  let tail: Promise<void> = Promise.resolve();
  let pending = 0;

  function hold(): () => void {
    pending += 1;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    tail = tail.then(() => gate);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      pending -= 1;
      open();
    };
  }

  function run<T>(task: () => Promise<T>): Promise<T> {
    if (pending === 0) {
      const release = hold();
      let result: Promise<T>;
      try {
        result = task();
      } catch (error) {
        release();
        return Promise.reject(error);
      }
      return result.finally(release);
    }

    pending += 1;
    const result = tail.then(task);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result.finally(() => {
      pending -= 1;
    });
  }

  return { isBusy: () => pending > 0, hold, run };
}
