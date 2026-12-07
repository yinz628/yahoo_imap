import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';
import { createAbortGuard, sendStreamError } from './http-stream.js';

function makeRes(headersSent: boolean) {
  const res: any = new EventEmitter();
  res.headersSent = headersSent;
  res.writableEnded = false;
  res.status = vi.fn(() => res);
  res.json = vi.fn();
  res.write = vi.fn();
  res.end = vi.fn();
  return res;
}

describe('sendStreamError', () => {
  it('returns a 500 JSON response before streaming starts', () => {
    const res = makeRes(false);

    sendStreamError(res, new Error('boom'));

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: 'boom' });
    expect(res.write).not.toHaveBeenCalled();
  });

  it('writes an NDJSON error message after headers are sent', () => {
    const res = makeRes(true);

    sendStreamError(res, new Error('mid-stream failure'));

    expect(res.status).not.toHaveBeenCalled();
    expect(res.write).toHaveBeenCalledWith(
      JSON.stringify({ type: 'error', error: 'mid-stream failure' }) + '\n'
    );
    expect(res.end).toHaveBeenCalled();
  });

  it('does not write when the response already ended or was destroyed', () => {
    const ended = makeRes(true);
    ended.writableEnded = true;

    sendStreamError(ended, new Error('too late'));
    expect(ended.write).not.toHaveBeenCalled();
    expect(ended.end).not.toHaveBeenCalled();

    const destroyed = makeRes(true);
    destroyed.destroyed = true;

    sendStreamError(destroyed, new Error('client gone'));
    expect(destroyed.write).not.toHaveBeenCalled();
    expect(destroyed.end).not.toHaveBeenCalled();
  });
});

describe('createAbortGuard', () => {
  it('stays false when the response closes normally after ending', () => {
    const req = new EventEmitter();
    const res = makeRes(false);
    const isAborted = createAbortGuard(req as any, res);

    res.writableEnded = true;
    res.emit('close');

    expect(isAborted()).toBe(false);
  });

  it('flips to true when the response closes before ending', () => {
    const req = new EventEmitter();
    const res = makeRes(false);
    const isAborted = createAbortGuard(req as any, res);

    expect(isAborted()).toBe(false);
    res.emit('close');

    expect(isAborted()).toBe(true);
  });

  it('flips to true when the request is aborted', () => {
    const req = new EventEmitter();
    const res = makeRes(false);
    const isAborted = createAbortGuard(req as any, res);

    req.emit('aborted');

    expect(isAborted()).toBe(true);
  });
});
