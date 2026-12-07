/**
 * Atomic JSON file writes.
 *
 * Every write goes to a temporary file in the same directory, is fsynced,
 * then renamed over the target. On POSIX and Windows NTFS a rename over an
 * existing file is atomic, so readers never observe a truncated document.
 *
 * Writes to the same resolved path are serialized through a KeyedMutex, which
 * prevents two concurrent handlers from racing on the same file even when one
 * uses a relative and the other an absolute path.
 */
import { promises as fs } from 'fs';
import { basename, dirname, join, resolve } from 'path';
import { randomUUID } from 'crypto';
import { KeyedMutex } from './async-lock.js';

const fileLocks = new KeyedMutex();

export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  // Serialize before touching the filesystem: a circular structure or BigInt
  // throws here and leaves the existing file untouched.
  const serialized = JSON.stringify(data, null, 2);
  const lockKey = resolve(filePath);

  await fileLocks.runExclusive(lockKey, () => writeAtomicNow(filePath, serialized));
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
