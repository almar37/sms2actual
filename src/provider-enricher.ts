import { z } from 'zod';
import type { Enricher, EnrichmentResult } from './types.js';
import {
  merchantClassificationInstruction,
  NoopEnricher,
  OpenCodeGoEnricher,
  parseClassification,
  redactProviderResponse,
} from './enricher.js';
import type { ConsoleConfig } from './console-config.js';
import { searchMerchant } from './merchant-search.js';

export class ConfigurableEnricher implements Enricher {
  private openCode?: { key: string; model: string; client: OpenCodeGoEnricher };
  constructor(
    private settings: ConsoleConfig,
    private fallback: Enricher = new NoopEnricher(),
    private fetchImpl: typeof fetch = fetch,
  ) {}
  async enrich(input: Parameters<Enricher['enrich']>[0]): Promise<EnrichmentResult> {
    if (!this.settings.get('ai')) return this.fallback.enrich(input);
    const settings = this.settings.ai();
    if (settings.provider === 'disabled') return new NoopEnricher().enrich();
    if (settings.provider === 'opencode') {
      if (this.openCode?.key !== settings.apiKey || this.openCode?.model !== settings.model)
        this.openCode = {
          key: settings.apiKey!,
          model: settings.model,
          client: new OpenCodeGoEnricher(settings.apiKey!, settings.model, this.fetchImpl),
        };
      return this.openCode.client.enrich(input);
    }
    if (!input.categories.length)
      return {
        status: 'no_categories',
        model: settings.model,
        durationMs: 0,
        error: 'Choose at least one category in AI classifier settings',
      };
    const merchantSearch =
      input.lookupMerchant === false
        ? undefined
        : await searchMerchant(input.merchant, this.fetchImpl);
    const request = {
      merchant: input.merchant,
      location: input.location,
      occurredAt: input.occurredAt,
      categories: input.categories,
      merchantSearch,
    };
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    let received = false;
    try {
      const claude = settings.provider === 'anthropic';
      const response = await this.fetchImpl(
        claude ? 'https://api.anthropic.com/v1/messages' : 'https://api.openai.com/v1/responses',
        {
          method: 'POST',
          signal: controller.signal,
          headers: claude
            ? {
                'content-type': 'application/json',
                'x-api-key': settings.apiKey!,
                'anthropic-version': '2023-06-01',
              }
            : { 'content-type': 'application/json', authorization: `Bearer ${settings.apiKey}` },
          body: JSON.stringify(
            claude
              ? {
                  model: settings.model,
                  max_tokens: 600,
                  system: merchantClassificationInstruction,
                  messages: [{ role: 'user', content: JSON.stringify(request) }],
                }
              : {
                  model: settings.model,
                  instructions: merchantClassificationInstruction,
                  input: JSON.stringify(request),
                  store: false,
                  text: { format: { type: 'json_object' } },
                },
          ),
        },
      );
      if (!response.ok) {
        const details = redactProviderResponse(
          (await response.text()).slice(0, 65_536),
          settings.apiKey!,
        );
        return {
          status: 'http_error',
          model: settings.model,
          durationMs: Date.now() - started,
          httpStatus: response.status,
          error: `Provider returned HTTP ${response.status}`,
          response: details,
          merchantSearch,
        };
      }
      received = true;
      const body = redactProviderResponse(await response.json(), settings.apiKey!) as any;
      const text = claude
        ? body.content
            ?.filter((c: any) => c.type === 'text')
            .map((c: any) => c.text)
            .join('')
        : body.output
            ?.flatMap((o: any) => o.content ?? [])
            .filter((c: any) => c.type === 'output_text')
            .map((c: any) => c.text)
            .join('');
      if (typeof text !== 'string' || !text.trim())
        throw new Error('Provider returned no classification text');
      const suggestion = parseClassification(text);
      if (!input.categories.some((c) => c.id === suggestion.categoryId))
        throw new Error('Provider selected an unknown category');
      return {
        status: 'success',
        suggestion,
        model: settings.model,
        durationMs: Date.now() - started,
        httpStatus: response.status,
        response: { suggestion },
        merchantSearch,
      };
    } catch (error) {
      return {
        status: controller.signal.aborted
          ? 'timeout'
          : received || error instanceof SyntaxError || error instanceof z.ZodError
            ? 'invalid_response'
            : 'network_error',
        model: settings.model,
        durationMs: Date.now() - started,
        error: redactProviderResponse(
          error instanceof Error ? error.message : 'Provider request failed',
          settings.apiKey!,
        ),
        merchantSearch,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
