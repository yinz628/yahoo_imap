/**
 * Atomic JSON file writes.
 *
 * Every write goes to a temporary file in the same directory, is fsynced,
 * then renamed over the target. On POSIX and Windows NTFS a rename over an
 * existing file is atomic, so readers never observe a truncated document.
 *
 * Writes to the same path are serialized through an in-process queue, which
 * prevents two concurrent handlers from racing on the same file.
 */
import { promises as fs } from 'fs';
import { basename, dirname, join } from 'path';
import { randomUUID } from 'crypto';

const writeQueues = new Map<string, Promise<void>>();

export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  // Serialize before touching the filesystem: a circular structure or BigInt
  // throws here and leaves the existing file untouched.
  const serialized = JSON.stringify(data, null, 2);

  const previous = writeQueues.get(filePath) ?? Promise.resolve();

  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  writeQueues.set(filePath, tail);

  await previous.catch(() => undefined);

  try {
    await writeAtomicNow(filePath, serialized);
  } finally {
    release();
    if (writeQueues.get(filePath) === tail) {
      writeQueues.delete(filePath);
    }
  }
}

async function writeAtomicNow(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath);
  await fs.mkdir(dir, { recursive: true });

  const tmpPath = join(dir, `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;

  try {
    handle = await fs.open(tmpPath, 'w');
    await handle.writeFile(content, 'utf-8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Ignore cleanup errors, the original error matters more.
      }
    }
    try {
      await fs.unlink(tmpPath);
    } catch {
      // Temp file may not exist if open() failed.
    }
    throw error;
  }
}
