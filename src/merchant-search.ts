import type { MerchantSearchResult } from './types.js';

const searchEndpoint = 'https://www.bing.com/search';
const maxResponseBytes = 262_144;

function plainText(value: string) {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#(x[\da-f]+|\d+);/gi, (_entity, code: string) => {
      const number =
        code.startsWith('x') || code.startsWith('X')
          ? Number.parseInt(code.slice(1), 16)
          : Number(code);
      return number > 0 && number <= 0x10ffff ? String.fromCodePoint(number) : ' ';
    })
    .replace(
      /&(amp|quot|apos|lt|gt);/g,
      (_entity, name: string) => ({ amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' })[name]!,
    )
    .replace(/\s+/g, ' ')
    .trim();
}

/** Public RSS results provide merchant evidence for every supported AI provider. */
export async function searchMerchant(
  merchant: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 5_000,
): Promise<MerchantSearchResult> {
  const query = merchant.normalize('NFKC').replace(/\s+/g, ' ').trim().slice(0, 100);
  const identifierCheck = query.replace(/[٠-٩۰-۹]/gu, (digit) =>
    String(digit.charCodeAt(0) - (digit <= '٩' ? 1632 : 1776)),
  );
  const compactIdentifier = identifierCheck.replace(/[\s*•xX()-]/g, '');
  const started = Date.now();
  if (
    !/\p{L}/u.test(query) ||
    /\d{6,}|\b[A-Z]{2}\d{2}[A-Z\d]{8,}\b/iu.test(compactIdentifier) ||
    /(?:account|iban|card|حساب|بطاقة).*\d{3}/iu.test(identifierCheck)
  )
    return {
      status: 'skipped',
      query: '',
      durationMs: 0,
      error: 'Descriptor contains a possible account or card identifier',
    };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let received = false;
  try {
    const url = new URL(searchEndpoint);
    url.searchParams.set('format', 'rss');
    url.searchParams.set('q', `${query} merchant official`);
    const response = await fetchImpl(url, {
      signal: controller.signal,
      headers: {
        accept: 'application/rss+xml, application/xml, text/xml',
        'user-agent': 'sms2actual/1.0',
      },
    });
    if (!response.ok)
      return {
        status: 'http_error',
        query,
        durationMs: Date.now() - started,
        httpStatus: response.status,
        error: `Merchant search returned HTTP ${response.status}`,
      };
    received = true;
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Merchant search returned an empty response');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > maxResponseBytes)
          throw new Error('Merchant search response exceeded its size limit');
        chunks.push(chunk.value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const xml = Buffer.concat(chunks).toString('utf8');
    if (!/<rss\b/i.test(xml)) throw new Error('Merchant search returned an invalid RSS response');
    const results: NonNullable<MerchantSearchResult['results']> = [];
    for (const item of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
      const field = (name: string) =>
        plainText(
          new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i').exec(item[1]!)?.[1] ?? '',
        );
      const title = field('title').slice(0, 200);
      const link = field('link');
      if (!title || !/^https?:\/\//i.test(link)) continue;
      results.push({
        title,
        url: link.slice(0, 2000),
        description: field('description').slice(0, 600),
      });
      if (results.length === 5) break;
    }
    return {
      status: results.length ? 'success' : 'empty',
      query,
      durationMs: Date.now() - started,
      httpStatus: response.status,
      results,
    };
  } catch (error) {
    return {
      status: controller.signal.aborted
        ? 'timeout'
        : received
          ? 'invalid_response'
          : 'network_error',
      query,
      durationMs: Date.now() - started,
      error: error instanceof Error ? error.message : 'Merchant search failed',
    };
  } finally {
    clearTimeout(timer);
  }
}
