import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { closeSpy, connectState } = vi.hoisted(() => ({
  closeSpy: vi.fn(),
  connectState: { impl: undefined as undefined | (() => Promise<void>) },
}));

vi.mock('imapflow', () => {
  return {
    ImapFlow: class {
      constructor(_options: unknown) {}
      connect(): Promise<void> {
        return connectState.impl ? connectState.impl() : Promise.resolve();
      }
      on(): this {
        return this;
      }
      close(): void {
        closeSpy();
      }
      noop(): Promise<void> {
        return Promise.resolve();
      }
      logout(): Promise<void> {
        return Promise.resolve();
      }
      list(): Promise<unknown[]> {
        return Promise.resolve([]);
      }
    },
  };
});

import { IMAPConnector } from './connector.js';
import type { IMAPConfig } from './types.js';

const config: IMAPConfig = {
  email: 'test@example.com',
  password: 'secret',
  host: 'imap.example.com',
  port: 993,
  tls: true,
};

describe('IMAPConnector timeout cleanup', () => {
  beforeEach(() => {
    closeSpy.mockReset();
    connectState.impl = undefined;
  });

  afterEach(() => {
    connectState.impl = undefined;
  });

  it('closes the client and swallows a late rejection when connect times out', async () => {
    let rejectConnect!: (error: Error) => void;
    connectState.impl = () =>
      new Promise<void>((_, reject) => {
        rejectConnect = reject;
      });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const connector = new IMAPConnector('yahoo', {
        maxRetries: 1,
        connectionTimeout: 10,
        retryDelay: 1,
        retryDelayMax: 1,
      });

      const result = await connector.connect(config);
      expect(result.success).toBe(false);
      expect(closeSpy).toHaveBeenCalled();

      // The timed-out connect rejects afterwards; it must not crash the process.
      rejectConnect(new Error('late connection failure'));
      await new Promise(resolve => setTimeout(resolve, 25));

      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('forceClose closes the socket and marks the connector disconnected', () => {
    const connector = new IMAPConnector('yahoo');
    const client = { close: vi.fn() };
    (connector as any).client = client;
    (connector as any).connectionHealthy = true;

    connector.forceClose();

    expect(client.close).toHaveBeenCalledTimes(1);
    expect(connector.isConnected()).toBe(false);
  });
});
