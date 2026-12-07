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
  const version = isIP(address);

  if (version === 4) {
    return isPrivateIPv4(address);
  }

  if (version === 6) {
    const lower = address.toLowerCase();

    if (lower === '::' || lower === '::1') {
      return true;
    }

    // IPv4-mapped address (::ffff:127.0.0.1)
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) {
      return isPrivateIPv4(mapped[1]);
    }

    // Link-local fe80::/10 and unique local fc00::/7
    if (/^fe[89ab][0-9a-f]:/.test(lower)) {
      return true;
    }
    if (/^f[cd][0-9a-f]{2}:/.test(lower)) {
      return true;
    }

    return false;
  }

  return true;
}

function isPrivateIPv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some(part => Number.isNaN(part) || part < 0 || part > 255)) {
    return true;
  }

  const [a, b] = parts;

  if (a === 0 || a === 10 || a === 127) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  // Carrier-grade NAT 100.64.0.0/10
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  // Multicast and reserved ranges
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
        const location = response.headers.get('location');
        if (!location) {
          return null;
        }
        current = new URL(location, current);
        continue;
      }

      if (!response.ok) {
        return null;
      }

      const contentType = response.headers.get('content-type') || '';
      if (!contentType.toLowerCase().includes('text/html')) {
        return null;
      }

      const html = (await response.text()).slice(0, MAX_REMOTE_HTML_LENGTH);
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
