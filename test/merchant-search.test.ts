import { describe, expect, it, vi } from 'vitest';
import { searchMerchant } from '../src/merchant-search.js';
import { OpenCodeGoEnricher } from '../src/enricher.js';
import { ConfigurableEnricher } from '../src/provider-enricher.js';
import type { ConsoleConfig } from '../src/console-config.js';

const rss =
  '<rss><channel><item><title>Sample &amp; Books</title><link>https://books.example/</link><description>Book shop &amp; stationery</description></item></channel></rss>';
const input = {
  merchant: 'SAMPLE BOOKS',
  occurredAt: '2026-11-29T10:00:00Z',
  categories: [{ id: 'shopping', name: 'Shopping' }],
};
const suggestion = {
  payee: 'Sample Books',
  categoryId: 'shopping',
  confidence: 0.9,
  reason: 'Book retailer',
};

describe('merchant online lookup', () => {
  it('searches only the merchant descriptor and provides useful bounded evidence', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(rss));
    const result = await searchMerchant(input.merchant, request);
    const url = new URL(String(request.mock.calls[0]![0]));
    expect(url.searchParams.get('q')).toBe('SAMPLE BOOKS merchant official');
    expect(result).toMatchObject({
      status: 'success',
      results: [
        {
          title: 'Sample & Books',
          url: 'https://books.example/',
          description: 'Book shop & stationery',
        },
      ],
    });
    expect(request.mock.calls[0]![1]).not.toHaveProperty('body');
  });

  it.each([
    '1234567890123456',
    'SA1234567890123456',
    'Merchant 12345678',
    'Card **1234',
    'Card ١٢٣٤ ٥٦٧٨ ٩٠١٢ ٣٤٥٦',
    'Account SA12 3456 7890 1234 5678 9012',
  ])('keeps possible account/card identifiers out of search (%s)', async (merchant) => {
    const request = vi.fn<typeof fetch>();
    expect(await searchMerchant(merchant, request)).toMatchObject({
      status: 'skipped',
      query: '',
    });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    [new Response('<html>Challenge</html>'), 'invalid_response'],
    [new Response('<rss><channel></channel></rss>'), 'empty'],
    [new Response('', { status: 429 }), 'http_error'],
    [new Response('<rss>' + 'x'.repeat(262_144)), 'invalid_response'],
  ])('reports search failures without throwing', async (response, status) => {
    expect(
      await searchMerchant(input.merchant, vi.fn<typeof fetch>().mockResolvedValue(response)),
    ).toMatchObject({ status });
  });

  it('aborts a slow search and reports the timeout', async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          );
        }),
    );
    expect(await searchMerchant(input.merchant, request, 5)).toMatchObject({ status: 'timeout' });
  });

  it.each(['opencode', 'openai', 'anthropic'] as const)(
    'passes online evidence into %s before classifying',
    async (provider) => {
      const request = vi.fn<typeof fetch>().mockImplementation(async (url) => {
        if (String(url).startsWith('https://www.bing.com/search')) return new Response(rss);
        const text = JSON.stringify(suggestion);
        return new Response(
          JSON.stringify(
            provider === 'opencode'
              ? { choices: [{ message: { content: text } }] }
              : provider === 'openai'
                ? { output: [{ content: [{ type: 'output_text', text }] }] }
                : { content: [{ type: 'text', text }] },
          ),
        );
      });
      const settings = {
        get: () => true,
        ai: () => ({ provider, apiKey: 'secret', model: 'model' }),
      } as unknown as ConsoleConfig;
      const result = await new ConfigurableEnricher(settings, undefined, request).enrich(input);
      expect(result).toMatchObject({
        status: 'success',
        suggestion,
        merchantSearch: { status: 'success' },
      });
      expect(request).toHaveBeenCalledTimes(2);
      const body = JSON.parse(String(request.mock.calls[1]![1]?.body));
      const content =
        provider === 'openai'
          ? body.input
          : (body.messages[1]?.content ?? body.messages[0].content);
      expect(JSON.parse(content).merchantSearch.results[0].url).toBe('https://books.example/');
    },
  );

  it.each(['opencode', 'openai', 'anthropic'] as const)(
    'supplies identifying phrases to %s and validates the selected catalog merchant',
    async (provider) => {
      const merchants = [
        {
          id: 'saved-books',
          payee: 'Sample Books',
          identifiers: ['SAMPLE BK'],
          categoryId: 'shopping',
        },
      ];
      let selectedId = 'saved-books';
      const request = vi.fn<typeof fetch>().mockImplementation(async () => {
        const text = JSON.stringify({
          ...suggestion,
          merchantId: selectedId,
          payee: 'Invented spelling',
          categoryId: 'food',
        });
        return new Response(
          JSON.stringify(
            provider === 'opencode'
              ? { choices: [{ message: { content: text } }] }
              : provider === 'openai'
                ? { output: [{ content: [{ type: 'output_text', text }] }] }
                : { content: [{ type: 'text', text }] },
          ),
        );
      });
      const settings = {
        get: () => true,
        ai: () => ({ provider, apiKey: 'secret', model: 'model' }),
      } as unknown as ConsoleConfig;
      const enricher = new ConfigurableEnricher(settings, undefined, request);
      const classificationInput = {
        ...input,
        merchant: 'SAMPLe BKS BRANCH 8',
        lookupMerchant: false,
        merchants,
        categories: [...input.categories, { id: 'food', name: 'Food' }],
      };

      expect(await enricher.enrich(classificationInput)).toMatchObject({
        status: 'success',
        suggestion: { merchantId: 'saved-books', payee: 'Sample Books', categoryId: 'shopping' },
      });
      const body = JSON.parse(String(request.mock.calls[0]![1]?.body));
      const content =
        provider === 'openai'
          ? body.input
          : (body.messages[1]?.content ?? body.messages[0].content);
      expect(JSON.parse(content).merchants).toEqual(merchants);

      selectedId = 'unknown-merchant';
      expect(await enricher.enrich(classificationInput)).toMatchObject({
        status: 'invalid_response',
        error: 'Unknown merchant ID',
      });
    },
  );

  it('continues classification after a failed search and keeps its diagnostics', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockImplementation(async (url) =>
        String(url).startsWith('https://www.bing.com/search')
          ? new Response('', { status: 503 })
          : new Response(
              JSON.stringify({ choices: [{ message: { content: JSON.stringify(suggestion) } }] }),
            ),
      );
    expect(await new OpenCodeGoEnricher('key', 'model', request).enrich(input)).toMatchObject({
      status: 'success',
      merchantSearch: { status: 'http_error', httpStatus: 503 },
    });
  });

  it('skips public search for a personal transfer counterparty', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify(suggestion) } }] }),
        ),
      );
    expect(
      await new OpenCodeGoEnricher('key', 'model', request).enrich({
        ...input,
        lookupMerchant: false,
      }),
    ).toMatchObject({ status: 'success' });
    expect(request).toHaveBeenCalledOnce();
    expect(String(request.mock.calls[0]![0])).toContain('/chat/completions');
  });

  it('reports missing categories before spending requests', async () => {
    const request = vi.fn<typeof fetch>();
    expect(
      await new OpenCodeGoEnricher('key', 'model', request).enrich({ ...input, categories: [] }),
    ).toMatchObject({ status: 'no_categories' });
    expect(request).not.toHaveBeenCalled();
  });

  it.each(['opencode', 'openai', 'anthropic'] as const)(
    'redacts reflected credentials in %s error diagnostics',
    async (provider) => {
      const request = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ error: { message: 'Invalid key secret-token' } }), {
          status: 401,
        }),
      );
      const settings = {
        get: () => true,
        ai: () => ({ provider, apiKey: 'secret-token', model: 'model' }),
      } as unknown as ConsoleConfig;
      const result = await new ConfigurableEnricher(settings, undefined, request).enrich({
        ...input,
        lookupMerchant: false,
      });
      expect(result).toMatchObject({ status: 'http_error', httpStatus: 401 });
      expect(JSON.stringify(result)).not.toContain('secret-token');
      expect(JSON.stringify(result)).toContain('[redacted]');
    },
  );

  it('accepts fenced classification JSON and bounded model explanations', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '```json\n' +
                  JSON.stringify({ ...suggestion, reason: 'x'.repeat(200) }) +
                  '\n```',
              },
            },
          ],
        }),
      ),
    );
    const result = await new OpenCodeGoEnricher('key', 'model', request).enrich({
      ...input,
      lookupMerchant: false,
    });
    expect(result.status).toBe('success');
    if (result.status === 'success') expect(result.suggestion.reason).toHaveLength(160);
  });
});
