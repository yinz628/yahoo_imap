import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'fs';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join, sep } from 'path';
import { writeJsonAtomic } from './atomic-json.js';

describe('writeJsonAtomic', () => {
  let dir: string;
  let target: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'yme-atomic-'));
    target = join(dir, 'data.json');
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('writes valid JSON and leaves no temp files behind', async () => {
    await writeJsonAtomic(target, { hello: 'world', n: 1 });

    const raw = await fs.readFile(target, 'utf-8');
    expect(JSON.parse(raw)).toEqual({ hello: 'world', n: 1 });
    expect(raw).toContain('\n  "hello"');

    const leftovers = (await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });

  it('serializes concurrent writes and ends with the last submitted value', async () => {
    const writes = Array.from({ length: 50 }, (_, i) =>
      writeJsonAtomic(target, { seq: i, padding: 'x'.repeat(100) })
    );

    await Promise.all(writes);

    const parsed = JSON.parse(await fs.readFile(target, 'utf-8'));
    expect(parsed.seq).toBe(49);

    const leftovers = (await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });

  it('does not touch the existing file when serialization fails', async () => {
    await writeJsonAtomic(target, { stable: true });

    const circular: Record<string, unknown> = {};
    circular.self = circular;

    await expect(writeJsonAtomic(target, circular)).rejects.toThrow();

    const parsed = JSON.parse(await fs.readFile(target, 'utf-8'));
    expect(parsed).toEqual({ stable: true });
  });

  it('keeps the queue usable after a failed write', async () => {
    await expect(writeJsonAtomic(target, { bad: 1n })).rejects.toThrow();

    await writeJsonAtomic(target, { recovered: true });
    expect(JSON.parse(await fs.readFile(target, 'utf-8'))).toEqual({ recovered: true });
  });

  it('serializes equivalent paths that resolve to the same file', async () => {
    const alias = `${dir}${sep}sub${sep}..${sep}data.json`;

    const writes = [
      ...Array.from({ length: 25 }, (_, i) => writeJsonAtomic(target, { seq: i })),
      ...Array.from({ length: 25 }, (_, i) => writeJsonAtomic(alias, { seq: 100 + i })),
    ];

    await Promise.all(writes);

    const parsed = JSON.parse(await fs.readFile(target, 'utf-8'));
    expect(parsed.seq).toBe(124);

    const leftovers = (await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });
});
