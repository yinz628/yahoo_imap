import { lookup } from 'dns/promises';
import { isIP } from 'net';
import { EmailParser } from './parser.js';

const SUPPORTED_BROWSER_VIEW_HOST_PREFIXES = ['click.email.', 'view.email.'];
const URL_REGEX = /https?:\/\/[^\s"'<>)]*/gi;
const MAX_BROWSER_VIEW_URLS = 2;
const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 10000;
const MAX_REMOTE_HTML_LENGTH = 500000;

type LookupFn = (
  hostname: string,
  options: { all: true }
) => Promise<Array<{ address: string; family: number }>>;

export async function resolveBrowserViewSearchableText(
  textContent: string,
  htmlContent: string | undefined,
  parser: EmailParser,
  enabled: boolean = false
): Promise<string> {
  const baseSearchableText = parser.buildSearchableText(textContent, htmlContent);

  if (!enabled) {
    return baseSearchableText;
  }

  const browserViewUrls = extractBrowserViewUrls(baseSearchableText).slice(0, MAX_BROWSER_VIEW_URLS);

  if (browserViewUrls.length === 0) {
    return baseSearchableText;
  }

  const segments = [baseSearchableText];

  for (const url of browserViewUrls) {
    const resolvedText = await fetchBrowserViewText(url, parser);
    if (resolvedText) {
      segments.push(resolvedText);
    }
  }

  return joinUniqueSegments(segments);
}

function extractBrowserViewUrls(content: string): string[] {
  const urls = new Set<string>();

  for (const match of content.matchAll(URL_REGEX)) {
    const candidate = trimTrailingPunctuation(match[0]);
    if (isSupportedBrowserViewUrl(candidate)) {
      urls.add(candidate);
    }
  }

  return [...urls];
}

function trimTrailingPunctuation(value: string): string {
  return value.replace(/[),.;]+$/g, '');
}

function isSupportedBrowserViewUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') {
      return false;
    }

    const hostname = url.hostname.toLowerCase();
    return SUPPORTED_BROWSER_VIEW_HOST_PREFIXES.some(prefix => hostname.startsWith(prefix));
  } catch {
    return false;
  }
}

/**
 * Basic SSRF guard: only public https URLs are fetchable. Loopback,
 * private, link-local, CGNAT and IPv6 ULA/loopback targets are rejected,
 * both as literals and after DNS resolution.
 */
export async function isPublicHttpsUrl(
  url: URL,
  resolver: LookupFn = lookup
): Promise<boolean> {
  if (url.protocol !== 'https:') {
    return false;
  }

  if (url.username || url.password) {
    return false;
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (!hostname) {
    return false;
  }

  if (isIP(hostname)) {
    return !isPrivateIp(hostname);
  }

  try {
    const addresses = await resolver(hostname, { all: true });
    if (addresses.length === 0) {
      return false;
    }
    return addresses.every(entry => !isPrivateIp(entry.address));
  } catch {
    return false;
  }
}

export function isPrivateIp(address: string): boolean {
  const normalized = address.replace(/^\[|\]$/g, '');
  const version = isIP(normalized);

  if (version === 4) {
    return isPrivateIPv4(normalized);
  }

  if (version === 6) {
    const hextets = parseIPv6(normalized);
    // Fail closed: an address we cannot parse is treated as private.
    if (!hextets) {
      return true;
    }
    return isPrivateIPv6(hextets);
  }

  return true;
}

/**
 * Parse an IPv6 address into exactly 8 16-bit hextets.
 * Supports `::` compression and an embedded dotted-quad IPv4 tail.
 * Returns null for zone ids, malformed input, or anything non-canonical.
 */
export function parseIPv6(address: string): number[] | null {
  const value = address.replace(/^\[|\]$/g, '').trim();
  if (!value.includes(':')) {
    return null;
  }
  // Zone ids (fe80::1%eth0) are never public.
  if (value.includes('%')) {
    return null;
  }

  const doubleColonParts = value.split('::');
  if (doubleColonParts.length > 2) {
    return null;
  }

  const hasCompression = doubleColonParts.length === 2;
  const leftText = doubleColonParts[0];
  const rightText = hasCompression ? doubleColonParts[1] : '';

  const left = parseHextetList(leftText, hasCompression);
  // The right side may be empty even without `::` (e.g. a full 8-hextet address).
  const right = parseHextetList(rightText, true);
  if (!left || !right) {
    return null;
  }

  let groups: number[];

  if (hasCompression) {
    const zeros = 8 - left.length - right.length;
    if (zeros < 1) {
      return null;
    }
    groups = [...left, ...new Array<number>(zeros).fill(0), ...right];
  } else {
    groups = [...left, ...right];
  }

  if (groups.length !== 8 || groups.some(group => group < 0 || group > 0xffff)) {
    return null;
  }

  return groups;
}

function parseHextetList(text: string, allowEmpty: boolean): number[] | null {
  if (text === '') {
    return allowEmpty ? [] : null;
  }

  const parts = text.split(':');
  const groups: number[] = [];

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];

    if (i === parts.length - 1 && part.includes('.')) {
      const ipv4 = parseIPv4Groups(part);
      if (!ipv4) {
        return null;
      }
      groups.push(...ipv4);
      continue;
    }

    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) {
      return null;
    }
    groups.push(parseInt(part, 16));
  }

  return groups;
}

function parseIPv4Groups(text: string): number[] | null {
  const parts = text.split('.').map(Number);
  if (parts.length !== 4 || parts.some(part => Number.isNaN(part) || part < 0 || part > 255)) {
    return null;
  }
  const [a, b, c, d] = parts;
  return [(a << 8) | b, (c << 8) | d];
}

function isPrivateIPv6(h: number[]): boolean {
  const allZero = h.every(group => group === 0);
  if (allZero) {
    return true;
  }

  // ::1 loopback
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 &&
      h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 1) {
    return true;
  }

  // ::ffff:0:0/96 IPv4-mapped — judge by the embedded IPv4 address.
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return isPrivateIPv4FromGroups(h[6], h[7]);
  }

  // ::ffff:0:0:0/96 IPv4-translated
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
    return true;
  }

  // ::/96 IPv4-compatible (deprecated)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return true;
  }

  // 64:ff9b::/96 and 64:ff9b:1::/48 NAT64
  if (h[0] === 0x0064 && h[1] === 0xff9b && (h[2] === 0 || h[2] === 1)) {
    return true;
  }

  // 100::/64 Discard-Only
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) {
    return true;
  }

  // 2001:0000::/32 Teredo
  if (h[0] === 0x2001 && h[1] === 0x0000) {
    return true;
  }

  // 2001:2::/48 Benchmarking
  if (h[0] === 0x2001 && h[1] === 0x0002 && h[2] === 0) {
    return true;
  }

  // 2001:10::/28 ORCHID
  if (h[0] === 0x2001 && (h[1] & 0xfff0) === 0x0010) {
    return true;
  }

  // 2001:db8::/32 Documentation
  if (h[0] === 0x2001 && h[1] === 0x0db8) {
    return true;
  }

  // 2002::/16 6to4 — judge by the embedded IPv4 address.
  if (h[0] === 0x2002) {
    return isPrivateIPv4FromGroups(h[1], h[2]);
  }

  // fc00::/7 Unique Local
  if ((h[0] & 0xfe00) === 0xfc00) {
    return true;
  }

  // fe80::/10 Link-Local
  if ((h[0] & 0xffc0) === 0xfe80) {
    return true;
  }

  // fec0::/10 deprecated Site-Local
  if ((h[0] & 0xffc0) === 0xfec0) {
    return true;
  }

  // ff00::/8 Multicast
  if ((h[0] & 0xff00) === 0xff00) {
    return true;
  }

  return false;
}

function isPrivateIPv4FromGroups(high: number, low: number): boolean {
  const a = (high >> 8) & 0xff;
  const b = high & 0xff;
  const c = (low >> 8) & 0xff;
  const d = low & 0xff;
  return isPrivateIPv4(`${a}.${b}.${c}.${d}`);
}

function isPrivateIPv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some(part => Number.isNaN(part) || part < 0 || part > 255)) {
    return true;
  }

  const [a, b, c] = parts;

  if (a === 0 || a === 10 || a === 127) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  // 172.16.0.0/12
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  // 192.168.0.0/16
  if (a === 192 && b === 168) {
    return true;
  }
  // 100.64.0.0/10 Carrier-grade NAT
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 0) {
    return true;
  }
  // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 0 && c === 2) {
    return true;
  }
  // 198.51.100.0/24 TEST-NET-2
  if (a === 198 && b === 51 && c === 100) {
    return true;
  }
  // 203.0.113.0/24 TEST-NET-3
  if (a === 203 && b === 0 && c === 113) {
    return true;
  }
  // 198.18.0.0/15 Benchmarking
  if (a === 198 && (b === 18 || b === 19)) {
    return true;
  }
  // 192.88.99.0/24 6to4 relay anycast
  if (a === 192 && b === 88 && c === 99) {
    return true;
  }
  // Multicast and reserved
  if (a >= 224) {
    return true;
  }

  return false;
}

async function fetchBrowserViewText(url: string, parser: EmailParser): Promise<string | null> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    let current = new URL(url);

    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
      // Re-validate every hop: a public URL may redirect to localhost.
      if (!(await isPublicHttpsUrl(current))) {
        return null;
      }

      const response = await fetch(current, {
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'user-agent': 'YahooMailExtractor/1.0',
        },
      });

      if (response.status >= 300 && response.status < 400) {
        // Release the redirect body before following the next hop.
        await response.body?.cancel().catch(() => undefined);
        const location = response.headers.get('location');
        if (!location) {
          return null;
        }
        current = new URL(location, current);
        continue;
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }

      const contentType = response.headers.get('content-type') || '';
      if (!contentType.toLowerCase().includes('text/html')) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }

      const html = await readTextWithLimit(response, MAX_REMOTE_HTML_LENGTH);
      const stripped = parser.stripHtml(html);

      return stripped || null;
    }

    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Read at most `maxBytes` from a response body, cancelling the underlying
 * stream once the limit is reached. Avoids buffering a huge response in
 * memory before truncating it.
 */
export async function readTextWithLimit(response: Response, maxBytes: number): Promise<string> {
  const body = response.body;
  if (!body || maxBytes <= 0) {
    await body?.cancel().catch(() => undefined);
    return '';
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }

      const remaining = maxBytes - total;
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => undefined);
        break;
      }

      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    // No-op if the stream is already closed.
    await reader.cancel().catch(() => undefined);
  }

  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf-8');
}

function joinUniqueSegments(values: string[]): string {
  const normalized = new Set<string>();
  const segments: string[] = [];

  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || normalized.has(trimmed)) {
      continue;
    }

    normalized.add(trimmed);
    segments.push(trimmed);
  }

  return segments.join('\n\n');
}
