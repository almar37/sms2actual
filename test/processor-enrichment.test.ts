import { banks, parsing } from './fixtures/banks.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventStore } from '../src/db.js';
import { Processor } from '../src/processor.js';
import type { ActualAdapter, AiSuggestion, Enricher, ResolvedConfig } from '../src/types.js';
import { merchantKey } from '../src/merchant-resolver.js';
import { ConsoleConfig } from '../src/console-config.js';

const stores: EventStore[] = [];
afterEach(() => {
  for (const store of stores) store.close();
  stores.length = 0;
});

function setup(suggestion: AiSuggestion | null, shouldThrow = false) {
  const store = new EventStore(':memory:');
  stores.push(store);
  const imported: Parameters<ActualAdapter['importTransactions']>[1] = [];
  const actual: ActualAdapter = {
    initialize: async () => {},
    serverVersion: async () => '26.9.0',
    shutdown: async () => {},
    sync: async () => {},
    accounts: async () => [],
    categories: async () => [],
    transactions: async () => [],
    transferPayee: async () => '',
    importTransactions: async (_account, transactions) => {
      imported.push(...transactions);
      return { added: ['actual-id'], updated: [], errors: [] };
    },
  };
  const enricher: Enricher = {
    enrich: vi.fn<Enricher['enrich']>(async () => {
      if (shouldThrow) throw new Error('quota exhausted');
      return suggestion
        ? {
            status: 'success',
            suggestion,
            model: 'test',
            durationMs: 1,
            httpStatus: 200,
            response: {},
          }
        : { status: 'disabled', durationMs: 0 };
    }),
  };
  const config: ResolvedConfig = {
    banks,
    parsing,
    accounts: [
      {
        key: 'sab-checking',
        id: 'account-id',
        name: 'Card',
        match: { bank: 'sab', accountSuffixes: ['5202'] },
      },
    ],
    bankFeesCategoryId: 'fees',
    eligibleCategories: [{ id: 'shopping', name: 'Shopping' }],
  };
  const { id } = store.enqueue({
    eventId: `event-${Math.random()}`,
    sender: 'SAB',
    message: 'SAB purchase Card **5202 Amount SAR 25.00 at Example Store on 2026-08-22 10:05',
    receivedAt: '2026-08-22T10:10:30+03:00',
  });
  return {
    store,
    imported,
    actual,
    enricher,
    config,
    processor: new Processor(store, actual, enricher, config),
    id,
  };
}

describe('processor enrichment', () => {
  it('pauses queue imports during an Actual edit and releases the gate after a failed edit', async () => {
    const { processor, imported } = setup(null);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const editing = processor.withActualAccess(async () => {
      await gate;
      throw new Error('Edit failed');
    });
    const failed = expect(editing).rejects.toThrow('Edit failed');
    await processor.tick();
    expect(imported).toHaveLength(0);
    await expect(processor.withActualAccess(async () => {})).rejects.toThrow('busy');
    release();
    await failed;
    await processor.tick();
    expect(imported).toHaveLength(1);
  });
  it('records parser review reasons without retrying or importing', async () => {
    const { store, imported, processor, id } = setup(null);
    store.db.prepare('UPDATE events SET payload=? WHERE id=?').run(
      JSON.stringify({
        eventId: id,
        sender: 'STC Bank',
        message: 'purchase amount SAR 25',
        receivedAt: '2026-08-22T10:10:30+03:00',
      }),
      id,
    );
    await processor.tick();

    expect(imported).toHaveLength(0);
    expect(store.get(id)).toMatchObject({
      status: 'needs_review',
      parser_reason: 'unsupported_sender',
      error: null,
      attempts: 0,
    });
  });

  it.each([
    [0.7, 'shopping'],
    [0.69, undefined],
  ])(
    'applies categories only at the 0.70 threshold (confidence %s)',
    async (confidence, category) => {
      const suggestion = {
        payee: 'Sample Books',
        categoryId: 'shopping',
        confidence,
        reason: 'x',
      };
      const { store, imported, processor, id } = setup(suggestion);
      await processor.tick();

      expect(imported[0]).toMatchObject({
        payee_name: confidence >= 0.7 ? 'Sample Books' : 'Example Store',
        category,
      });
      expect(JSON.parse(store.get(id)!.suggestion!)).toEqual(suggestion);
      expect(JSON.parse(store.get(id)!.parsed!).importCategoryId).toBe(category ?? null);
    },
  );

  it('imports the unenriched transaction when enrichment fails', async () => {
    const { store, imported, processor, id } = setup(null, true);
    await processor.tick();

    expect(store.get(id)?.status).toBe('imported');
    expect(imported[0]).toMatchObject({ payee_name: 'Example Store', category: undefined });
    expect(store.enrichmentAttempts(id).at(-1)?.status).toBe('llm_network_error');
  });

  it('keeps a named outside payer while categorizing without public merchant lookup', async () => {
    const { store, imported, enricher, processor, id } = setup({
      payee: 'Different Business',
      categoryId: 'shopping',
      confidence: 0.99,
      reason: 'guess',
    });
    store.db.prepare('UPDATE events SET payload=? WHERE id=?').run(
      JSON.stringify({
        sender: 'SAB',
        message: 'transfer received From: Example Person To: 5202 Amount: SAR 50',
        receivedAt: '2026-08-22T10:10:30+03:00',
      }),
      id,
    );
    await processor.tick();
    expect(imported[0]).toMatchObject({
      payee_name: 'Example Person',
      category: 'shopping',
      amount: 5000,
    });
    expect(enricher.enrich).toHaveBeenCalledWith(
      expect.objectContaining({ merchant: 'Example Person', lookupMerchant: false }),
    );
    expect(store.merchants.find('Example Person')).toMatchObject({
      payee: 'Example Person',
      source: 'ai',
    });
    expect(JSON.parse(store.enrichmentAttempts(id).at(-1)!.details)).toMatchObject({
      payeeApplied: false,
      payeeReason: 'counterparty_name_preserved',
      categoryApplied: true,
    });
  });

  it('logs the merchant conflict that skipped a purchase classifier request', async () => {
    const { store, imported, enricher, processor, id } = setup(null);
    store.merchants.observe('Example Store');
    store.merchants.flag('Example Store', 'Conflicting saved merchant names');
    await processor.tick();
    expect(imported[0]).toMatchObject({ payee_name: 'Example Store' });
    expect(enricher.enrich).not.toHaveBeenCalled();
    expect(store.enrichmentAttempts(id).at(-1)).toMatchObject({ status: 'not_applicable' });
    expect(JSON.parse(store.enrichmentAttempts(id).at(-1)!.details)).toEqual({
      kind: 'purchase',
      reason: 'merchant_conflict',
    });
  });

  it('uses a prior mapping without calling the LLM', async () => {
    const { store, imported, processor, id } = setup(null);
    store.putMapping({
      account_id: 'account-id',
      merchant_key: merchantKey('Example Store'),
      payee: 'Sample Books',
      category_id: 'shopping',
      source: 'actual',
      source_ref: 'actual-old',
      decision_at: '2026-08-01T00:00:00.000Z',
    });
    await processor.tick();

    expect(imported[0]).toMatchObject({ payee_name: 'Sample Books', category: 'shopping' });
    expect(store.enrichmentAttempts(id).at(-1)?.status).toBe('history_hit');
  });

  it('provides confirmed merchant phrases and eligible defaults to AI without copying the catalog into logs', async () => {
    const { store, enricher, processor, id } = setup(null);
    const saved = store.merchants.save(undefined, 'Sample Books', ['SAMPLE BK'], 'shopping');
    const other = store.merchants.save(undefined, 'Other Books', ['OTHER BK'], 'ineligible');
    store.merchants.observe('Unconfirmed Business');

    await processor.tick();

    expect(enricher.enrich).toHaveBeenCalledWith(
      expect.objectContaining({
        merchants: expect.arrayContaining([
          {
            id: saved.id,
            payee: 'Sample Books',
            identifiers: ['SAMPLE BK'],
            categoryId: 'shopping',
          },
          { id: other.id, payee: 'Other Books', identifiers: ['OTHER BK'] },
        ]),
      }),
    );
    const request = vi.mocked(enricher.enrich).mock.calls[0]![0];
    expect(request.merchants).toHaveLength(2);
    expect(
      store
        .enrichmentAttempts(id)
        .every((attempt) => !JSON.parse(attempt.details).request?.merchants),
    ).toBe(true);
  });

  it('keeps an AI category unconfirmed when supplying a confirmed merchant name', async () => {
    const { store, enricher, processor } = setup(null);
    store.merchants.record({
      identifier: 'SAMPLE BK',
      payee: 'Sample Books',
      source: 'local',
      at: '2026-08-01T00:00:00Z',
    });
    store.merchants.record({
      identifier: 'SAMPLE BK',
      payee: 'Sample Books',
      categoryId: 'shopping',
      source: 'ai',
      at: '2026-08-02T00:00:00Z',
    });
    const merchant = store.merchants.find('SAMPLE BK')!;
    expect(merchant).toMatchObject({ name_confirmed: 1, category_priority: 1 });

    await processor.tick();

    expect(vi.mocked(enricher.enrich).mock.calls[0]![0].merchants).toEqual([
      { id: merchant.id, payee: 'Sample Books', identifiers: ['SAMPLE BK'] },
    ]);
  });

  it('uses a managed merchant phrase with the category supplied by its message template', async () => {
    const { store, imported, actual, enricher, config } = setup(null);
    store.merchants.save(undefined, 'My Store', ['Example'], 'other');
    const settings = new ConsoleConfig(store, 'test-secret');
    settings.set('templates', [
      {
        id: 'purchases',
        name: 'Purchases',
        bank: 'sab',
        kind: 'purchase',
        pattern: 'SAB purchase Card **{suffix} Amount SAR {amount} at {merchant} on {date}',
        categoryId: 'shopping',
        enabled: true,
      },
    ]);
    const processor = new Processor(store, actual, enricher, config, 5, 0.7, undefined, settings);

    await processor.tick();

    expect(imported[0]).toMatchObject({ payee_name: 'My Store', category: 'shopping' });
    expect(enricher.enrich).not.toHaveBeenCalled();
  });

  it('uses receipt time and preserves the chosen merchant when importing a reviewed transaction', async () => {
    const { store, imported, processor, id } = setup({
      payee: 'AI Business',
      categoryId: 'shopping',
      confidence: 0.99,
      reason: 'business',
    });
    store.db.exec('CREATE TABLE console_overrides(event_id TEXT PRIMARY KEY,value TEXT NOT NULL)');
    store.db.prepare('INSERT INTO console_overrides VALUES(?,?)').run(
      id,
      JSON.stringify({
        accountId: 'account-id',
        merchant: 'Reviewed Business',
        merchantId: 'selected-id',
        transaction: {
          bank: 'sab',
          kind: 'purchase',
          accountAlias: '5202',
          amountCents: -2500,
          feeCents: 0,
          payee: 'Reviewed Business',
          occurredAt: '2020-01-01T01:00:00+03:00',
          note: 'Reviewed',
        },
      }),
    );

    await processor.tick();

    expect(imported[0]).toMatchObject({
      payee_name: 'Reviewed Business',
      category: 'shopping',
      date: '2026-08-22',
    });
    expect(JSON.parse(store.get(id)!.parsed!).occurredAt).toBe('2026-08-22T10:10:30.000+03:00');
    expect(JSON.parse(store.enrichmentAttempts(id).at(-1)!.details)).toMatchObject({
      payeeApplied: false,
      payeeReason: 'reviewed_name_preserved',
    });
  });

  it('applies a confident merchant name with AI provenance and keeps independent history evidence', async () => {
    const { store, imported, actual, enricher, processor, id } = setup({
      payee: 'Canonical merchant',
      categoryId: 'shopping',
      confidence: 0.99,
      reason: 'guess',
    });
    await processor.tick();
    expect(imported[0]).toMatchObject({ payee_name: 'Canonical merchant', category: 'shopping' });
    expect(store.mapping('account-id', 'example store')?.source).toBe('ai');
    expect(store.merchants.find('Example Store')).toMatchObject({
      payee: 'Canonical merchant',
      source: 'ai',
      name_confirmed: 0,
    });
    expect(JSON.parse(store.enrichmentAttempts(id).at(-1)!.details)).toMatchObject({
      payeeApplied: true,
    });
    actual.categories = async () => [{ id: 'shopping', name: 'Shopping' }];
    actual.transactions = async () => [
      {
        id: 'actual-id',
        accountId: 'account-id',
        date: imported[0]!.date,
        importedId: imported[0]!.imported_id,
        importedPayee: 'Example Store',
        payeeName: 'Canonical merchant',
        categoryId: 'shopping',
      },
    ];
    await processor.refreshMappings();
    store.enqueue({
      eventId: 'next',
      sender: 'SAB',
      message: 'SAB purchase Card **5202 Amount SAR 30 at Example Store on 2026-08-23 10:05',
      receivedAt: '2026-08-23T10:10:30+03:00',
    });
    await processor.tick();
    expect(enricher.enrich).toHaveBeenCalledTimes(2);
    expect(
      store.enrichmentAttempts('next').some((attempt) => attempt.status === 'history_hit'),
    ).toBe(false);
  });

  it.each([0.69, 0.7])('changes formatting only above the threshold (%s)', async (confidence) => {
    const { imported, processor } = setup({
      payee: 'EXAMPLE STORE',
      categoryId: 'shopping',
      confidence,
      reason: 'formatting',
    });
    await processor.tick();
    expect(imported[0]?.payee_name).toBe(confidence >= 0.7 ? 'EXAMPLE STORE' : 'Example Store');
  });
});
