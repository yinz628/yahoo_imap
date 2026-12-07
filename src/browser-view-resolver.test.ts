import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lookup } from 'dns/promises';
import { EmailParser } from './parser.js';
import { isPrivateIp, isPublicHttpsUrl, parseIPv6, readTextWithLimit, resolveBrowserViewSearchableText } from './browser-view-resolver.js';

vi.mock('dns/promises', () => ({
  lookup: vi.fn(),
}));

const lookupMock = vi.mocked(lookup);

function htmlResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

function redirectResponse(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: { location },
  });
}

describe('resolveBrowserViewSearchableText', () => {
  const parser = new EmailParser();

  beforeEach(() => {
    lookupMock.mockReset();
    lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as any);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('appends browser-view page text when a supported click.email link is present', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      htmlResponse('<html><body><td>Online: Use code <b>Z64TTVC7G3G6</b></td></body></html>')
    );

    vi.stubGlobal('fetch', fetchMock);

    const searchable = await resolveBrowserViewSearchableText(
      'View this email in a browser https://click.email.bloomingdales.com/?qs=test',
      undefined,
      parser,
      true
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(searchable).toContain('View this email in a browser https://click.email.bloomingdales.com/?qs=test');
    expect(searchable).toContain('Online: Use code Z64TTVC7G3G6');
  });

  it('does not fetch arbitrary links from email content', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const searchable = await resolveBrowserViewSearchableText(
      'Check this order https://example.com/order?id=123',
      undefined,
      parser
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(searchable).toBe('Check this order https://example.com/order?id=123');
  });

  it('does not fetch browser-view links when the feature is disabled', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const searchable = await resolveBrowserViewSearchableText(
      'View this email in a browser https://click.email.bloomingdales.com/?qs=test',
      undefined,
      parser,
      false
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(searchable).toBe('View this email in a browser https://click.email.bloomingdales.com/?qs=test');
  });

  it('does not fetch when the supported hostname resolves to a private address', async () => {
    lookupMock.mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as any);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const base = 'View this email in a browser https://click.email.evil.example/?qs=test';
    const searchable = await resolveBrowserViewSearchableText(base, undefined, parser, true);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(searchable).toBe(base);
  });

  it('blocks a redirect to an http loopback address', async () => {
    const fetchMock = vi.fn().mockResolvedValue(redirectResponse('http://127.0.0.1/admin'));
    vi.stubGlobal('fetch', fetchMock);

    const base = 'View this email in a browser https://click.email.bloomingdales.com/?qs=test';
    const searchable = await resolveBrowserViewSearchableText(base, undefined, parser, true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(searchable).toBe(base);
  });

  it('blocks a redirect to a private IPv4 address', async () => {
    const fetchMock = vi.fn().mockResolvedValue(redirectResponse('https://10.1.2.3/internal'));
    vi.stubGlobal('fetch', fetchMock);

    const base = 'View this email in a browser https://click.email.bloomingdales.com/?qs=test';
    const searchable = await resolveBrowserViewSearchableText(base, undefined, parser, true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(searchable).toBe(base);
  });

  it('follows a redirect to a public https page', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(redirectResponse('https://view.email.bloomingdales.com/page'))
      .mockResolvedValueOnce(htmlResponse('<html><body>Code SAVE20</body></html>'));
    vi.stubGlobal('fetch', fetchMock);

    const searchable = await resolveBrowserViewSearchableText(
      'View this email in a browser https://click.email.bloomingdales.com/?qs=test',
      undefined,
      parser,
      true
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(searchable).toContain('Code SAVE20');
  });

  it('blocks a redirect to an IPv4-mapped IPv6 address and cancels its body', async () => {
    let redirectCancelled = false;
    const redirectBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('redirecting'));
      },
      cancel() {
        redirectCancelled = true;
      },
    });

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(redirectBody, {
        status: 302,
        headers: { location: 'https://[::ffff:127.0.0.1]/admin' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const base = 'View this email in a browser https://click.email.bloomingdales.com/?qs=test';
    const searchable = await resolveBrowserViewSearchableText(base, undefined, parser, true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(redirectCancelled).toBe(true);
    expect(searchable).toBe(base);
  });
});

describe('isPrivateIp', () => {
  it('classifies loopback, private, link-local and CGNAT ranges as private', () => {
    for (const address of [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.1.1',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      'fd00::1',
      'fe80::1',
      '::ffff:192.168.1.1',
    ]) {
      expect(isPrivateIp(address), address).toBe(true);
    }
  });

  it('classifies public addresses as public', () => {
    for (const address of ['8.8.8.8', '93.184.216.34', '172.32.0.1', '2606:4700:4700::1111']) {
      expect(isPrivateIp(address), address).toBe(false);
    }
  });
});

describe('parseIPv6', () => {
  it('expands compressed and dotted-quad forms to 8 hextets', () => {
    expect(parseIPv6('::1')).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(parseIPv6('::ffff:7f00:1')).toEqual([0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]);
    expect(parseIPv6('::ffff:127.0.0.1')).toEqual([0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]);
    expect(parseIPv6('2001:db8::1')).toEqual([0x2001, 0x0db8, 0, 0, 0, 0, 0, 1]);
    expect(parseIPv6('2606:4700:4700:0000:0000:0000:0000:1111')).toEqual([
      0x2606, 0x4700, 0x4700, 0, 0, 0, 0, 0x1111,
    ]);
  });

  it('rejects zone ids and malformed input', () => {
    expect(parseIPv6('fe80::1%eth0')).toBeNull();
    expect(parseIPv6('1:2:3')).toBeNull();
    expect(parseIPv6('1::2::3')).toBeNull();
    expect(parseIPv6('gggg::1')).toBeNull();
  });
});

describe('isPublicHttpsUrl IPv6', () => {
  const blockedUrls = [
    'https://[::ffff:127.0.0.1]/',
    'https://[::ffff:10.0.0.1]/',
    'https://[::ffff:169.254.169.254]/',
    'https://[::ffff:192.168.1.1]/',
    'https://[0:0:0:0:0:0:0:1]/',
    'https://[ff02::1]/',
    'https://[64:ff9b::127.0.0.1]/',
    'https://[100::1]/',
    'https://[2001:db8::1]/',
    'https://[fc00::1]/',
    'https://[fe80::1]/',
    'https://[fec0::1]/',
    'https://[2002:c0a8:0101::1]/',
  ];

  for (const url of blockedUrls) {
    it(`rejects ${url}`, async () => {
      expect(await isPublicHttpsUrl(new URL(url))).toBe(false);
    });
  }

  it('allows a public IPv6 literal', async () => {
    expect(await isPublicHttpsUrl(new URL('https://[2606:4700:4700::1111]/'))).toBe(true);
    expect(
      await isPublicHttpsUrl(new URL('https://[2606:4700:4700:0000:0000:0000:0000:1111]/'))
    ).toBe(true);
  });
});

describe('readTextWithLimit', () => {
  it('stops at the byte limit and cancels the stream', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('abcdefghij'));
        // Intentionally left open so the reader must cancel.
      },
      cancel() {
        cancelled = true;
      },
    });

    const response = new Response(stream);
    const text = await readTextWithLimit(response, 4);

    expect(text).toBe('abcd');
    expect(cancelled).toBe(true);
  });

  it('returns a short body unchanged', async () => {
    expect(await readTextWithLimit(new Response('hello'), 100)).toBe('hello');
  });
});
