import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EventStore } from '../src/db.js';
import { Processor } from '../src/processor.js';
import { messageImportIds } from '../src/message-delete.js';
import { stableId } from '../src/transaction-id.js';
import type {
  ActualAdapter,
  ActualTransaction,
  Enricher,
  ParsedTransaction,
  ResolvedConfig,
} from '../src/types.js';
import { banks, parsing } from './fixtures/banks.js';

const paths: string[] = [];
const stores: EventStore[] = [];
afterEach(() => {
  for (const store of stores) store.close();
  for (const path of paths) rmSync(path, { recursive: true, force: true });
  stores.length = 0;
  paths.length = 0;
});

const config: ResolvedConfig = {
  banks,
  parsing,
  accounts: [
    {
      key: 'checking',
      id: 'checking-id',
      name: 'Checking',
      match: { bank: 'sab', accountSuffixes: ['5202'] },
    },
    {
      key: 'savings',
      id: 'savings-id',
      name: 'Savings',
      match: { bank: 'alrajhi', accountSuffixes: ['7404'] },
    },
  ],
  bankFeesCategoryId: 'fees',
  eligibleCategories: [],
};
const ai: Enricher = { enrich: async () => ({ status: 'disabled', durationMs: 0 }) };
const input = {
  eventId: 'interrupted-transfer',
  sender: 'SAB',
  message: 'Outgoing transfer From: 5202 To: 7404 Amount: SAR 100 Fees: SAR 1 on 2026-08-21 23:59',
  receivedAt: '2026-08-22T00:01:12.345+03:00',
};

function openStore(path: string) {
  const store = new EventStore(path);
  stores.push(store);
  return store;
}
function databasePath() {
  const path = mkdtempSync(join(tmpdir(), 'sms2actual-recovery-'));
  paths.push(path);
  return join(path, 'events.sqlite');
}
function actual(rows: Map<string, ActualTransaction>, failAfterFee = false): ActualAdapter {
  return {
    initialize: async () => {},
    serverVersion: async () => '26.9.0',
    shutdown: async () => {},
    sync: async () => {},
    accounts: async () => [],
    categories: async () => [],
    transactions: async () => [],
    transferPayee: async (id) => `transfer:${id}`,
    importTransactions: async (_account, transactions) => {
      const added: string[] = [];
      for (const transaction of transactions) {
        if (rows.has(transaction.imported_id)) continue;
        rows.set(transaction.imported_id, transaction);
        added.push(transaction.imported_id);
      }
      if (
        failAfterFee &&
        transactions.some((transaction) => transaction.payee_name === 'Bank Fees')
      )
        throw new Error('Response lost after Actual saved the fee');
      return { added, updated: [], errors: [] };
    },
  };
}

describe('persistent import recovery', () => {
  it.each([true, false])(
    'resubmits a legacy purchase with its Actual entry retained %s',
    async (retained) => {
      const store = openStore(databasePath());
      const purchase = {
        ...input,
        eventId: 'restored-purchase',
        message: 'Purchase Card **5202 Amount: SAR 25 at Shop on 2026-08-21 23:59',
      };
      const { id } = store.enqueue(purchase);
      const legacy: ParsedTransaction = {
        bank: 'sab',
        kind: 'purchase',
        accountAlias: '5202',
        amountCents: -2500,
        principalCents: -2500,
        feeCents: 0,
        payee: 'Shop',
        occurredAt: '2026-08-21T23:59:00.000+03:00',
        note: 'Parsed sab purchase',
      };
      const legacyId = stableId(legacy, 'checking');
      const ledger = new Map<string, ActualTransaction>();
      if (retained)
        ledger.set(legacyId, {
          imported_id: legacyId,
          date: '2026-08-21',
          amount: -2500,
          payee_name: 'Shop',
        });
      store.update(id, 'imported', { parsed: legacy, actualTransactionId: legacyId });
      store.deleteMessage(id, undefined, [], messageImportIds(config, store.get(id)!));
      expect(store.enqueue(purchase)).toEqual({ id, duplicate: false });
      const adapter = actual(ledger);
      adapter.accounts = async () => [{ id: 'checking-id', name: 'Checking' }];
      adapter.transactions = async () =>
        [...ledger.values()].map((row) => ({
          id: row.imported_id,
          accountId: 'checking-id',
          date: row.date,
          amount: row.amount,
          importedId: row.imported_id,
          payeeName: row.payee_name,
        }));

      await new Processor(store, adapter, ai, config).tick();

      expect(store.get(id)?.status).toBe('imported');
      expect(ledger.size).toBe(1);
      const restored = JSON.parse(store.get(id)!.parsed!) as ParsedTransaction;
      expect(restored.occurredAt).toBe(purchase.receivedAt);
      if (retained) {
        expect(store.get(id)?.actual_transaction_id).toBe(legacyId);
        expect(restored.importIds?.main).toBe(legacyId);
        expect([...ledger.values()][0]?.date).toBe('2026-08-21');
      } else expect([...ledger.values()][0]?.date).toBe('2026-08-22');
    },
  );

  it.each([false, true])(
    'preserves legacy import IDs and dates across restart with fee already saved %s',
    async (feeAlreadySaved) => {
      const path = databasePath();
      const previous = openStore(path);
      const { id } = previous.enqueue(input);
      const legacy: ParsedTransaction = {
        bank: 'sab',
        kind: 'transfer_out',
        accountAlias: '5202',
        transferCounterpartyAlias: '7404',
        amountCents: -10100,
        principalCents: -10000,
        feeCents: 100,
        payee: 'Bank transfer',
        occurredAt: '2026-08-21T23:59:00.000+03:00',
        note: 'Parsed sab transfer_out',
      };
      const principalId = stableId(legacy, 'checking', 'principal');
      const feeId = stableId(legacy, 'checking', 'fee');
      const rows = new Map<string, ActualTransaction>([
        [
          principalId,
          {
            imported_id: principalId,
            date: '2026-08-21',
            amount: -10000,
            payee: 'transfer:savings-id',
          },
        ],
      ]);
      if (feeAlreadySaved)
        rows.set(feeId, {
          imported_id: feeId,
          date: '2026-08-21',
          amount: -100,
          payee_name: 'Bank Fees',
        });
      previous.update(id, 'processing', { parsed: legacy, parserRevision: 18 });
      previous.close();
      stores.splice(stores.indexOf(previous), 1);

      const store = openStore(path);
      store.recover();
      const processor = new Processor(store, actual(rows), ai, config);
      await processor.tick();

      expect(store.get(id)?.status).toBe('imported');
      expect([...rows.keys()].sort()).toEqual([principalId, feeId].sort());
      const parsed = JSON.parse(store.get(id)!.parsed!) as ParsedTransaction;
      expect(parsed.occurredAt).toBe(legacy.occurredAt);
      expect(parsed.importIds).toMatchObject({ principal: principalId, fee: feeId });
      expect(rows.get(feeId)?.date).toBe('2026-08-21');
    },
  );

  it('reuses persisted IDs after a fee response is lost and the service restarts', async () => {
    const path = databasePath();
    const firstStore = openStore(path);
    const { id } = firstStore.enqueue(input);
    const rows = new Map<string, ActualTransaction>();
    await new Processor(firstStore, actual(rows, true), ai, config).tick();
    expect(firstStore.get(id)?.status).toBe('queued');
    expect(rows.size).toBe(2);
    const firstParsed = JSON.parse(firstStore.get(id)!.parsed!) as ParsedTransaction;
    expect(firstParsed.occurredAt).toBe(input.receivedAt);
    expect(firstParsed.importIds).toBeDefined();
    firstStore.close();
    stores.splice(stores.indexOf(firstStore), 1);

    const store = openStore(path);
    store.update(id, 'queued', { nextAttemptAt: new Date(0).toISOString() });
    await new Processor(store, actual(rows), ai, config).tick();

    expect(store.get(id)?.status).toBe('imported');
    expect(rows.size).toBe(2);
    expect(JSON.parse(store.get(id)!.parsed!).importIds).toEqual(firstParsed.importIds);
    expect([...rows.values()].map((row) => row.date)).toEqual(['2026-08-22', '2026-08-22']);
  });
});
