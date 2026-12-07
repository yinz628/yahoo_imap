/**
 * Per-key asynchronous mutex.
 *
 * Tasks submitted for the same key run strictly one after another in
 * submission order. Tasks for different keys are independent. A task that
 * throws releases the lock and does not poison the queue for later tasks.
 */
export class KeyedMutex {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly active = new Set<string>();

  /**
   * Returns true while a task is executing for the given key.
   */
  isBusy(key: string): boolean {
    return this.active.has(key);
  }

  /**
   * Acquire the lock for `key` and return a release function.
   * The release function is idempotent.
   */
  async acquire(key: string): Promise<() => void> {
    const previous = this.queues.get(key) ?? Promise.resolve();

    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });

    const tail = previous.then(() => current);
    this.queues.set(key, tail);

    await previous.catch(() => undefined);

    this.active.add(key);
    let released = false;

    return () => {
      if (released) {
        return;
      }
      released = true;
      this.active.delete(key);
      release();
      if (this.queues.get(key) === tail) {
        this.queues.delete(key);
      }
    };
  }

  /**
   * Run `task` exclusively for `key`.
   */
  async runExclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
    const release = await this.acquire(key);
    try {
      return await task();
    } finally {
      release();
    }
  }
}
