import type { Request, Response } from 'express';

/**
 * Error responder for endpoints that may already be streaming NDJSON.
 * Once headers are sent a status code cannot be changed, so the error is
 * emitted as a final NDJSON message instead.
 */
export function sendStreamError(res: Response, error: unknown): void {
  const message = error instanceof Error ? error.message : 'Unknown error';

  if (res.headersSent) {
    if (res.writableEnded || res.destroyed) {
      return;
    }
    try {
      res.write(JSON.stringify({ type: 'error', error: message }) + '\n');
      res.end();
    } catch {
      // Client is gone; nothing left to do.
    }
    return;
  }

  res.status(500).json({ error: message });
}

/**
 * Tracks whether the client went away before the response finished.
 * A normal response triggers `close` only after `writableEnded` is set.
 */
export function createAbortGuard(req: Request, res: Response): () => boolean {
  let aborted = false;

  const markAborted = () => {
    if (!res.writableEnded) {
      aborted = true;
    }
  };

  req.once('aborted', markAborted);
  res.once('close', markAborted);

  return () => aborted;
}
