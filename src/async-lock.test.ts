import { describe, it, expect } from 'vitest';
import { KeyedMutex } from './async-lock.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('KeyedMutex', () => {
  it('serializes concurrent tasks for the same key', async () => {
    const mutex = new KeyedMutex();
    let active = 0;
    let maxActive = 0;
    const order: number[] = [];

    const tasks = Array.from({ length: 20 }, (_, i) =>
      mutex.runExclusive('session-1', async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        order.push(i);
        await delay(1);
        active--;
      })
    );

    await Promise.all(tasks);

    expect(maxActive).toBe(1);
    expect(order).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });

  it('runs tasks for different keys independently', async () => {
    const mutex = new KeyedMutex();
    let activeA = 0;
    let activeB = 0;
    let overlap = false;

    const taskA = mutex.runExclusive('a', async () => {
      activeA++;
      await delay(10);
      activeA--;
    });
    const taskB = mutex.runExclusive('b', async () => {
      activeB++;
      await delay(10);
      activeB--;
    });

    const observer = setInterval(() => {
      if (activeA > 0 && activeB > 0) overlap = true;
    }, 1);

    await Promise.all([taskA, taskB]);
    clearInterval(observer);

    expect(overlap).toBe(true);
  });

  it('releases the lock when a task throws and keeps the queue usable', async () => {
    const mutex = new KeyedMutex();

    await expect(
      mutex.runExclusive('s', async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    await expect(mutex.runExclusive('s', async () => 42)).resolves.toBe(42);
  });

  it('reports busy state while a task is running', async () => {
    const mutex = new KeyedMutex();
    expect(mutex.isBusy('s')).toBe(false);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const running = mutex.runExclusive('s', async () => {
      await gate;
    });

    await delay(1);
    expect(mutex.isBusy('s')).toBe(true);

    release();
    await running;
    expect(mutex.isBusy('s')).toBe(false);
  });
});
