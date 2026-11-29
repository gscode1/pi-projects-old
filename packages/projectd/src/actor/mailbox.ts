// The serialized mailbox of one child's actor (01 §3.4): every input for that child runs in arrival order and a failing
// input is reported, never allowed to break the chain. Shared by the thread actor and the coordinator actor.

export class Mailbox {
  private chain: Promise<void> = Promise.resolve();
  private readonly onError: (what: string, err: unknown) => void;

  /** `onError` logs a failed input (the owner picks its literal log message). */
  constructor(onError: (what: string, err: unknown) => void) {
    this.onError = onError;
  }

  enqueue(what: string, fn: () => void | Promise<void>): Promise<void> {
    const next = this.chain.then(fn).catch((err: unknown) => this.onError(what, err));
    this.chain = next;
    return next;
  }

  /** Resolves once every input queued so far has run. */
  drain(): Promise<void> {
    return this.chain;
  }
}
