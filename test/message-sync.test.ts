import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventStore } from '../src/db.js';
import { ConsoleConfig } from '../src/console-config.js';
import { readMessageActual, saveMessageActual } from '../src/message-sync.js';
import { stableId } from '../src/transaction-id.js';
import type {
  ActualAdapter,
  ActualTransactionUpdate,
  HistoricalTransaction,
  ParsedTransaction,
  ResolvedConfig,
} from '../src/types.js';
import { banks, parsing } from './fixtures/banks.js';

const stores: EventStore[] = [];
afterEach(() => {
  for (const store of stores) store.close();
  stores.length = 0;
});
const now = '2026-11-07T22:09:00+03:00';
function fixture(fee = 0) {
  const store = new EventStore(':memory:');
  stores.push(store);
  new ConsoleConfig(store, 'test-secret-for-message-sync');
  const config: ResolvedConfig = {
    banks,
    parsing,
    accounts: [
      {
        id: 'checking',
        key: 'checking',
        name: 'Checking',
        match: { bank: 'sab', accountSuffixes: ['1234'] },
      },
      {
        id: 'credit',
        key: 'credit',
        name: 'Credit',
        match: { bank: 'sab', accountSuffixes: ['5678'] },
      },
    ],
    bankFeesCategoryId: 'fees',
    eligibleCategories: [],
  };
  const tx: ParsedTransaction = {
    bank: 'sab',
    kind: fee ? 'transfer_out' : 'purchase',
    accountAlias: '1234',
    amountCents: -(20000 + fee),
    principalCents: fee ? -20000 : undefined,
    feeCents: fee,
    payee: 'SMS merchant',
    occurredAt: now,
    note: 'Parsed sab purchase',
  };
  const { id } = store.enqueue({
    sender: 'SAB',
    message: 'Original SMS is immutable',
    receivedAt: now,
  });
  store.update(id, 'imported', { parsed: tx, actualTransactionId: 'principal-id' });
  const rows: HistoricalTransaction[] = [
    {
      id: 'principal-id',
      accountId: 'checking',
      amount: -20000,
      date: '2026-11-07',
      payeeName: 'Merchant edited in Actual',
      categoryId: 'bills',
      notes: 'Actual notes',
    },
  ];
  if (fee)
    rows.push({
      id: 'fee-id',
      accountId: 'checking',
      amount: -fee,
      date: '2026-11-07',
      payeeName: 'Bank Fees',
      importedId: stableId(tx, 'checking', 'fee'),
      categoryId: 'bills',
      notes: 'Actual notes',
    });
  const updateTransactions = vi.fn(async (updates: ActualTransactionUpdate[]) => {
    for (const update of updates)
      Object.assign(
        rows.find((row) => row.id === update.id)!,
        {
          accountId: update.accountId,
          date: update.date,
          amount: update.amount,
          payeeName: update.payeeName,
          categoryId: update.categoryId ?? undefined,
          notes: update.notes,
          transferAccountId: update.transferAccountId,
        },
      );
  });
  const importTransactions = vi.fn<ActualAdapter['importTransactions']>(
    async (accountId, transactions) => {
      rows.push(
        ...transactions.map((transaction) => ({
          id: 'new-fee-id',
          accountId,
          amount: transaction.amount,
          date: transaction.date,
          importedId: transaction.imported_id,
          categoryId: transaction.category,
          notes: transaction.notes,
          payeeName: transaction.payee_name,
        })),
      );
      return { added: ['new-fee-id'], updated: [], errors: [] };
    },
  );
  const actual: ActualAdapter = {
    initialize: async () => {},
    shutdown: async () => {},
    serverVersion: async () => '26.9.0',
    sync: vi.fn(async () => {}),
    accounts: async () => config.accounts.map(({ id, name }) => ({ id, name })),
    categories: async () => [],
    transactions: async (accountId) => rows.filter((row) => row.accountId === accountId),
    transferPayee: async () => 'transfer-payee',
    importTransactions,
    updateTransactions,
  };
  return {
    store,
    config,
    actual,
    rows,
    id,
    tx,
    importTransactions,
    updateTransactions,
    read: () => readMessageActual(actual, store, config, store.get(id)!),
    save: (edit: Parameters<typeof saveMessageActual>[4], revision: string) =>
      saveMessageActual(actual, store, config, store.get(id)!, edit, revision),
  };
}
describe('message to Actual synchronization', () => {
  it('permits a merchant rename refresh while retaining dates, fee fields, and row identities in its revision', async () => {
    const f = fixture(29);
    const before = await f.read();
    f.rows[0]!.payeeName = 'Preferred merchant';
    const renamed = await f.read();
    expect(renamed.revision).not.toBe(before.revision);
    expect(renamed.revisionWithoutPayee).toBe(before.revisionWithoutPayee);
    f.rows[0]!.date = '2026-11-08';
    const moved = await f.read();
    expect(moved.form.occurredAt).toBe(renamed.form.occurredAt);
    expect(moved.revisionWithoutPayee).not.toBe(renamed.revisionWithoutPayee);
    f.rows[0]!.date = '2026-11-07';
    f.rows[1]!.notes = 'Concurrent fee edit';
    expect((await f.read()).revisionWithoutPayee).not.toBe(renamed.revisionWithoutPayee);
    await expect(f.save(renamed.form, renamed.revision)).rejects.toThrow('changed in Actual');
    expect(f.actual.updateTransactions).not.toHaveBeenCalled();
  });
  it('loads current Actual fields and updates the same transaction using SMS arrival time', async () => {
    const f = fixture();
    const before = await f.read();
    expect(before.form).toMatchObject({
      categoryId: 'bills',
      payee: 'Merchant edited in Actual',
      notes: 'Actual notes',
      amountCents: 20000,
    });
    const raw = f.store.get(f.id)!.payload;
    await f.save(
      {
        ...before.form,
        accountId: 'credit',
        categoryId: 'travel',
        payee: 'Air Arabia',
        amountCents: 94570,
        occurredAt: '2026-11-08T10:00:00+03:00',
        notes: 'Flight\nFamily visit',
      },
      before.revision,
    );
    expect(f.rows).toHaveLength(1);
    expect(f.rows[0]).toMatchObject({
      id: 'principal-id',
      accountId: 'credit',
      amount: -94570,
      categoryId: 'travel',
      payeeName: 'Air Arabia',
      date: '2026-11-07',
      notes: 'Flight\nFamily visit',
    });
    expect(f.importTransactions).not.toHaveBeenCalled();
    expect(f.store.get(f.id)?.payload).toBe(raw);
    expect(JSON.parse(f.store.get(f.id)!.parsed!).importCategoryId).toBe('travel');
    expect(JSON.parse(f.store.get(f.id)!.parsed!).occurredAt).toBe('2026-11-07T22:09:00.000+03:00');
    const reopened = await f.read();
    expect(reopened.form).toMatchObject({
      accountId: 'credit',
      categoryId: 'travel',
      payee: 'Air Arabia',
    });
    await f.save({ ...reopened.form, categoryId: undefined, notes: '' }, reopened.revision);
    expect(f.rows[0]).toMatchObject({ categoryId: undefined, notes: '' });
    expect(f.rows).toHaveLength(1);
  });
  it('uses arrival for a retained transaction whose stored and Actual dates differ', async () => {
    const f = fixture();
    f.store.update(f.id, 'imported', {
      parsed: { ...f.tx, occurredAt: '2026-10-01T11:00:00+03:00' },
    });
    f.rows[0]!.date = '2026-10-02';
    const before = await f.read();
    expect(before.form.occurredAt).toBe('2026-11-07T22:09:00.000+03:00');
    await f.save({ ...before.form, occurredAt: '2026-12-31T00:00:00Z' }, before.revision);
    expect(f.rows[0]!.date).toBe('2026-11-07');
  });
  it('preserves the existing date for historical records without their receipt payload', async () => {
    const f = fixture();
    f.store.db.prepare('UPDATE events SET payload=NULL WHERE id=?').run(f.id);
    f.rows[0]!.date = '2026-10-02';
    const before = await f.read();
    expect(before.form.occurredAt).toBe('2026-10-02T22:09:00.000+03:00');
    await f.save({ ...before.form, occurredAt: '2026-12-31T00:00:00Z' }, before.revision);
    expect(f.rows[0]!.date).toBe('2026-10-02');
  });
  it('updates only the selected merchant category and preserves management phrases', async () => {
    const f = fixture();
    f.store.observeMerchant(f.tx.payee);
    const original = f.store.merchants.find(f.tx.payee)!;
    const selected = f.store.merchants.save(undefined, 'Chosen Bakery', ['BAKERY'], 'bills');
    const before = await f.read();
    await f.save(
      { ...before.form, payee: selected.payee, merchantId: selected.id, categoryId: 'travel' },
      before.revision,
    );
    expect(f.rows[0]).toMatchObject({ payeeName: 'Chosen Bakery', categoryId: 'travel' });
    expect(f.store.merchants.get(selected.id)).toMatchObject({
      identifiers: ['BAKERY'],
      category_id: 'travel',
      name_priority: 4,
    });
    expect(f.store.merchants.get(original.id)).toMatchObject({
      payee: f.tx.payee,
      category_id: null,
    });
  });
  it('keeps an unconfirmed AI merchant unchanged on a notes-only edit', async () => {
    const f = fixture();
    f.store.merchants.record({
      identifier: 'Merchant edited in Actual',
      payee: 'Merchant edited in Actual',
      source: 'ai',
      categoryId: 'travel',
      at: now,
    });
    const merchant = f.store.merchants.find('Merchant edited in Actual')!;
    const before = await f.read();
    await f.save({ ...before.form, merchantId: merchant.id, notes: 'Extra note' }, before.revision);
    expect(f.store.merchants.get(merchant.id)).toMatchObject({
      source: 'ai',
      name_confirmed: 0,
      category_id: 'travel',
    });
  });
  it('rejects stale forms before any mutation', async () => {
    const f = fixture();
    const before = await f.read();
    f.rows[0]!.notes = 'Changed by another Actual client';
    await expect(f.save({ ...before.form, categoryId: 'travel' }, before.revision)).rejects.toThrow(
      'changed in Actual',
    );
    expect(f.updateTransactions).not.toHaveBeenCalled();
    expect(f.importTransactions).not.toHaveBeenCalled();
  });
  it('never recreates a deleted linked transaction', async () => {
    const f = fixture();
    const before = await f.read();
    f.rows.length = 0;
    await expect(f.save(before.form, before.revision)).rejects.toThrow('deleted');
    expect(f.importTransactions).not.toHaveBeenCalled();
    expect(f.updateTransactions).not.toHaveBeenCalled();
  });
  it('updates both external transfer entries in the same category', async () => {
    const f = fixture(29);
    const before = await f.read();
    await f.save(
      {
        ...before.form,
        categoryId: 'water',
        amountCents: 30000,
        feeCents: 57,
        notes: 'Water bill',
      },
      before.revision,
    );
    expect(f.rows).toHaveLength(2);
    expect(f.rows[0]).toMatchObject({ amount: -30000, categoryId: 'water', notes: 'Water bill' });
    expect(f.rows[1]).toMatchObject({ amount: -57, categoryId: 'water', notes: 'Water bill' });
    expect(f.importTransactions).not.toHaveBeenCalled();
  });
  it('preserves a combined legacy debit without creating a second fee', async () => {
    const f = fixture(29);
    f.rows.pop();
    f.rows[0]!.amount = -20029;
    const before = await f.read();
    expect(before.combinedFee).toBe(true);
    await f.save({ ...before.form, categoryId: 'water', feeCents: 57 }, before.revision);
    expect(f.rows[0]).toMatchObject({ amount: -20057, categoryId: 'water' });
    expect(f.importTransactions).not.toHaveBeenCalled();
  });
  it('keeps a linked transfer uncategorized and uses Bank Fees for its fee', async () => {
    const f = fixture(29);
    const before = await f.read();
    await f.save(
      { ...before.form, targetAccountId: 'credit', categoryId: undefined },
      before.revision,
    );
    expect(f.updateTransactions.mock.calls[0]![0][0]).toMatchObject({
      id: 'principal-id',
      transferAccountId: 'credit',
      categoryId: null,
    });
    expect(f.rows[1]?.categoryId).toBe('fees');
  });
  it('finds an older fee by import ID and stops if that fee is missing', async () => {
    const f = fixture(29);
    expect((await f.read()).fee?.id).toBe('fee-id');
    f.rows.pop();
    await expect(f.read()).rejects.toThrow('fee transaction is missing');
  });
  it('retains a new fee link if a later write fails, so retrying cannot duplicate it', async () => {
    const f = fixture();
    const before = await f.read();
    f.updateTransactions.mockRejectedValueOnce(new Error('Write failed'));
    const edit = { ...before.form, kind: 'transfer_out' as const, feeCents: 29 };
    await expect(f.save(edit, before.revision)).rejects.toThrow('Write failed');
    expect(JSON.parse(f.store.get(f.id)!.parsed!).importedFeeId).toBe('new-fee-id');
    const reopened = await f.read();
    await f.save(edit, reopened.revision);
    expect(f.importTransactions).toHaveBeenCalledTimes(1);
    expect(f.rows).toHaveLength(2);
  });
  it('does not overwrite split transactions', async () => {
    const f = fixture();
    f.rows[0]!.isSplit = true;
    await expect(f.read()).rejects.toThrow('split transactions');
    expect(f.updateTransactions).not.toHaveBeenCalled();
  });
  it('links a counterpart SMS to the opposite side of the Actual transfer', async () => {
    const f = fixture();
    f.store.db.prepare('UPDATE events SET actual_transaction_id=NULL WHERE id=?').run(f.id);
    const other = f.store.enqueue({ sender: 'SAB', message: 'Other side', receivedAt: now });
    f.store.update(other.id, 'imported', { actualTransactionId: 'opposite-id' });
    f.store.recordTransfer(f.id, 'checking', '5678', -20000, now, other.id);
    f.rows.push({
      id: 'opposite-id',
      accountId: 'credit',
      transferId: 'principal-id',
      date: '2026-11-07',
      amount: 20000,
    });
    expect((await f.read()).principal.id).toBe('principal-id');
  });
});
