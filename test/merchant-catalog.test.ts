import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventStore } from '../src/db.js';
import { matchingMerchantId } from '../src/merchant-catalog.js';
import { MerchantResolver } from '../src/merchant-resolver.js';

const stores: EventStore[] = [];
afterEach(() => {
  for (const s of stores) s.close();
  stores.length = 0;
});
const at = '2026-11-10T10:00:00.000Z';
const memory = () => {
  const s = new EventStore(':memory:');
  stores.push(s);
  return s;
};

describe('shared merchants', () => {
  it('matches managed phrases anywhere and prefers the longest saved phrase over observed descriptions', () => {
    const s = memory();
    s.merchants.observe('AMAZON SA RIYADH');
    const general = s.merchants.save(undefined, 'Amazon', ['Amazon'], 'shopping');
    const fresh = s.merchants.save(undefined, 'Amazon Fresh', ['AMAZON FRESH'], 'food');
    expect(s.merchants.find('POS amazon-sa Riyadh')?.id).toBe(general.id);
    expect(s.merchants.find('POS Amazon-Fresh Riyadh')?.id).toBe(fresh.id);
    expect(s.merchants.list()).toHaveLength(3);
    expect(new MerchantResolver(s, {} as never, {} as never).lookup('POS AMAZON SA')).toMatchObject(
      {
        payee: 'Amazon',
        category_id: 'shopping',
      },
    );
  });
  it('keeps automatic descriptions exact until their phrases are managed', () => {
    const s = memory();
    for (const name of ['Go', 'Golden bakery']) s.merchants.observe(name);
    expect(s.merchants.list()).toHaveLength(2);
    expect(s.merchants.find('Golden bakery')?.payee).toBe('Golden bakery');
    expect(s.merchants.find('Go city')).toBeUndefined();
    const reviewed = s.merchants.review(undefined, 'Coffee', 'food');
    expect(s.merchants.find('Coffee shop')).toBeUndefined();
    expect(s.merchants.find('Coffee')?.id).toBe(reviewed.id);
    s.merchants.save(reviewed.id, reviewed.payee, reviewed.identifiers, 'food');
    expect(s.merchants.find('Coffee shop')?.id).toBe(reviewed.id);
  });
  it('uses identical deterministic tie ordering for stored and prospective merchant rules', () => {
    const s = memory();
    const second = s.merchants.save(undefined, 'Other', ['CCC'], 'shopping');
    const first = s.merchants.save(undefined, 'First', ['AAA'], 'food');
    const name = 'CCC AAA';
    expect(s.merchants.find(name)?.id).toBe(first.id);
    expect(matchingMerchantId(name, s.merchants.list())).toBe(first.id);
    expect(
      matchingMerchantId(name, [
        { id: 'new-merchant', identifiers: ['AAA'], name_priority: 4 },
        { ...second },
      ]),
    ).toBe('new-merchant');
  });
  it('retains exact suppression for observed names and phrase suppression for managed rules', () => {
    const s = memory();
    s.merchants.observe('Go');
    s.merchants.delete(s.merchants.find('Go')!.id);
    s.merchants.observe('Go');
    expect(s.merchants.find('Go')).toBeUndefined();
    s.merchants.observe('Golden bakery');
    expect(s.merchants.find('Golden bakery')?.payee).toBe('Golden bakery');
    const managed = s.merchants.save(undefined, 'Coffee', ['COFFEE POS'], 'food');
    s.merchants.delete(managed.id);
    s.merchants.observe('COFFEE POS RIYADH');
    expect(s.merchants.find('COFFEE POS RIYADH')).toBeUndefined();
  });
  it('reports the conflicting phrase and owner before changing either merchant', () => {
    const s = memory();
    const first = s.merchants.save(undefined, 'First', ['POS ONE'], 'food');
    const second = s.merchants.save(undefined, 'Second', ['POS TWO'], 'shopping');
    const before = s.merchants.list();
    expect(() => s.merchants.save(first.id, 'Second', ['POS ONE', 'pos-two'], 'food')).toThrow(
      'Identifying phrase “pos-two” already belongs to merchant “Second”.',
    );
    expect(s.merchants.list()).toEqual(before);
    expect(s.merchants.save(first.id, 'Second', ['POS ONE'], 'shopping').identifiers).toEqual([
      'POS ONE',
      'POS TWO',
    ]);
    expect(s.merchants.get(second.id)).toBeUndefined();
  });
  it('learns review category corrections while preserving managed phrase ownership', () => {
    const s = memory();
    const merchant = s.merchants.save(undefined, 'Coffee', ['COFFEE POS'], 'shopping');
    const reviewed = s.merchants.review(merchant.id, merchant.payee, 'food');
    expect(reviewed).toMatchObject({
      identifiers: ['COFFEE POS'],
      name_priority: 4,
      category_id: 'food',
    });
    s.merchants.resetHistory();
    expect(s.merchants.find('COFFEE POS RIYADH')?.category_id).toBe('food');
    expect(s.merchants.review(merchant.id, merchant.payee).category_id).toBe('food');
  });

  it('shares all identifiers, name and category across accounts and combines same-name merchants', () => {
    const s = memory();
    const first = s.merchants.save(
      undefined,
      'My coffee shop',
      ['COFFEE-POS', 'Coffee House'],
      'food',
    );
    const second = s.merchants.save(undefined, ' my coffee shop ', ['CAFE TERMINAL'], 'food');
    expect(second.id).toBe(first.id);
    expect(s.merchants.list()).toHaveLength(1);
    expect(new Set(second.identifiers)).toEqual(
      new Set(['COFFEE-POS', 'Coffee House', 'CAFE TERMINAL']),
    );
    const resolver = new MerchantResolver(s, {} as never, {} as never);
    for (const identifier of second.identifiers)
      expect(resolver.lookup(identifier)).toMatchObject({
        payee: ' my coffee shop ',
        category_id: 'food',
      });
  });
  it('keeps names and removed identifiers stable through history refreshes, reset and stale legacy observations', () => {
    const s = memory();
    const first = s.merchants.save(undefined, 'Cafe', ['POS-A', 'POS-B'], 'food');
    s.merchants.save(first.id, 'Cafe', ['POS-B'], null);
    s.putMapping({
      account_id: 'old',
      merchant_key: 'pos a',
      payee: 'Old cafe',
      category_id: 'shopping',
      source: 'actual',
      source_ref: 'legacy',
      decision_at: at,
    });
    s.merchants.observe('POS-A');
    s.merchants.resetHistory();
    s.resetSmsData();
    expect(s.merchants.find('POS-A')).toBeUndefined();
    expect(s.merchants.find('POS-B')).toMatchObject({ payee: 'Cafe', category_id: null });
    s.merchants.save(first.id, 'Cafe', ['POS-A', 'POS-B'], 'food');
    expect(s.merchants.find('POS-A')?.id).toBe(first.id);
  });
  it('rejects an identifier owned by a different merchant and merges deliberately when names match', () => {
    const s = memory();
    const one = s.merchants.save(undefined, 'First', ['POS-ONE'], 'food');
    const two = s.merchants.save(undefined, 'Second', ['POS-TWO'], 'shopping');
    expect(() => s.merchants.save(one.id, 'First', ['POS-ONE', 'POS-TWO'], 'food')).toThrow(
      /already belongs/,
    );
    expect(() => s.merchants.save(one.id, 'First', ['POS-ONE', 'pos one'], 'food')).toThrow(
      /unique/,
    );
    const merged = s.merchants.save(two.id, 'First', ['POS-TWO'], 'food');
    expect(merged.identifiers).toEqual(['POS-ONE', 'POS-TWO']);
    expect(s.merchants.list()).toHaveLength(1);
    expect(s.merchants.find('POS-ONE')?.id).toBe(two.id);
  });
  it('keeps deleted merchants removed through history refresh, restart and SMS reset until explicitly restored', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sms-merchant-deletion-'));
    const path = join(directory, 'events.sqlite');
    let s = new EventStore(path);
    try {
      const merchant = s.merchants.save(undefined, 'Cafe', ['CAFE-POS', 'CAFE CARD'], 'food');
      s.putMapping({
        account_id: 'checking',
        merchant_key: 'cafe pos',
        payee: 'Cafe',
        category_id: 'food',
        source: 'actual',
        source_ref: 'historic-cafe',
        decision_at: at,
      });
      expect(s.merchants.delete(merchant.id)).toBe(true);
      expect(s.merchants.delete(merchant.id)).toBe(false);
      s.close();
      s = new EventStore(path);
      s.merchants.observe('CAFE-POS');
      s.merchants.resetHistory();
      s.rebuildMerchantMappings();
      s.resetSmsData();
      expect(s.merchants.list()).toEqual([]);
      s.merchants.record({
        identifier: 'CAFE CARD',
        payee: 'Cafe',
        categoryId: 'food',
        source: 'actual',
        at,
      });
      expect(s.merchants.list()).toEqual([]);
      const restored = s.merchants.save(undefined, 'Cafe', ['CAFE-POS', 'CAFE CARD'], 'food');
      expect(s.merchants.find('CAFE-POS')?.id).toBe(restored.id);
      expect(s.merchants.find('CAFE CARD')?.id).toBe(restored.id);
    } finally {
      s.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it('rolls deletion back if the merchant cannot be removed', () => {
    const s = memory();
    const merchant = s.merchants.save(undefined, 'Cafe', ['CAFE-POS'], 'food');
    s.db.exec(
      "CREATE TRIGGER fail_merchant_delete BEFORE DELETE ON merchants BEGIN SELECT RAISE(ABORT,'simulated deletion failure'); END",
    );
    expect(() => s.merchants.delete(merchant.id)).toThrow(/simulated deletion failure/);
    expect(s.merchants.get(merchant.id)).toEqual(merchant);
    expect(s.db.prepare('SELECT * FROM suppressed_merchant_identifiers').all()).toEqual([]);
  });
  it('never groups unrelated identifiers using an unconfirmed AI payee guess', () => {
    const s = memory();
    for (const merchant_key of ['unrelated one', 'unrelated two'])
      s.putMapping({
        account_id: 'old',
        merchant_key,
        payee: 'Same guess',
        category_id: 'food',
        source: 'ai',
        source_ref: merchant_key,
        decision_at: at,
      });
    expect(s.merchants.list()).toHaveLength(2);
    expect(s.merchants.find('unrelated one')?.name_confirmed).toBe(0);
  });
});

it('merges a deployed account-scoped database once on startup, retaining identifiers, conflicts and originals', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sms-merchant-migration-'));
  const path = join(directory, 'events.sqlite');
  try {
    const old = new EventStore(path);
    // Simulate deployment data written by the previous release, before any catalog existed.
    old.db.exec("DELETE FROM service_migrations WHERE key='global-merchants-v1'");
    const profile = old.db.prepare(
      'INSERT INTO merchant_profiles(account_id,merchant_key,merchant,payee,renamed,updated_at) VALUES(?,?,?,?,1,?)',
    );
    const mapping = old.db.prepare(
      'INSERT INTO merchant_mappings(account_id,merchant_key,payee,category_id,source,decision_at,updated_at) VALUES(?,?,?,?,?,?,?)',
    );
    for (const [account, key, identifier, category] of [
      ['checking', 'coffee pos', 'COFFEE-POS', 'food'],
      ['credit', 'coffee pos', 'COFFEE-POS', 'food'],
      ['another card', 'coffee terminal', 'Coffee Terminal', 'shopping'],
    ]) {
      profile.run(account, key, identifier, 'My coffee shop', at);
      mapping.run(account, key, 'My coffee shop', category, 'local', at, at);
    }
    old.db
      .prepare(
        'INSERT INTO merchant_profiles(account_id,merchant_key,merchant,payee,renamed,updated_at) VALUES(?,?,?,?,0,?)',
      )
      .run('cash', 'unknown pos', 'Unknown POS', 'Unknown POS', at);
    const event = old.enqueue({
      sender: 'SAB',
      message: 'Original SMS must stay intact',
      receivedAt: at,
    });
    const original = old.get(event.id);
    old.close();
    const migrated = new EventStore(path);
    const coffee = migrated.merchants.find('COFFEE-POS')!;
    expect(migrated.merchants.list()).toHaveLength(2);
    expect(coffee.identifiers).toEqual(['COFFEE-POS', 'Coffee Terminal']);
    expect(coffee).toMatchObject({ payee: 'My coffee shop', category_id: null, conflict: 1 });
    expect(coffee.reviewReason).toContain('categories');
    expect(migrated.get(event.id)).toEqual(original);
    expect(migrated.db.prepare('SELECT COUNT(*) n FROM merchant_profiles').get()).toEqual({ n: 4 });
    migrated.merchants.save(coffee.id, coffee.payee, coffee.identifiers, 'food');
    migrated.close();
    const restarted = new EventStore(path);
    try {
      expect(restarted.merchants.find('Coffee Terminal')).toMatchObject({
        id: coffee.id,
        category_id: 'food',
        conflict: 0,
      });
      expect(restarted.merchants.list()).toHaveLength(2);
      expect(
        restarted.db
          .prepare("SELECT value FROM service_migrations WHERE key='global-merchants-v1'")
          .get(),
      ).toBeDefined();
    } finally {
      restarted.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('rolls the entire migration back on failure and can retry without losing scoped data', () => {
  const s = memory();
  s.db.exec("DELETE FROM service_migrations WHERE key='global-merchants-v1'");
  const insert = s.db.prepare(
    'INSERT INTO merchant_profiles(account_id,merchant_key,merchant,payee,renamed,updated_at) VALUES(?,?,?,?,1,?)',
  );
  insert.run('one', 'first pos', 'First POS', 'First', at);
  insert.run('two', 'second pos', 'Second POS', 'Second', at);
  s.db.exec(
    "CREATE TRIGGER fail_alias BEFORE INSERT ON merchant_identifiers WHEN NEW.merchant_key='second pos' BEGIN SELECT RAISE(ABORT,'simulated migration failure'); END",
  );
  expect(() => s.merchants.migrate()).toThrow(/simulated migration failure/);
  expect(s.merchants.list()).toEqual([]);
  expect(
    s.db.prepare("SELECT 1 FROM service_migrations WHERE key='global-merchants-v1'").get(),
  ).toBeUndefined();
  expect(s.db.prepare('SELECT COUNT(*) n FROM merchant_profiles').get()).toEqual({ n: 2 });
  s.db.exec('DROP TRIGGER fail_alias');
  s.merchants.migrate();
  expect(s.merchants.list()).toHaveLength(2);
});

it('does not merge explicit merchants when an older Actual payee disagrees with their saved names', () => {
  const s = memory();
  const one = s.merchants.save(undefined, 'First cafe', ['FIRST-POS'], 'food');
  const two = s.merchants.save(undefined, 'Second cafe', ['SECOND-POS'], 'shopping');
  s.putMapping({
    account_id: 'old-card',
    merchant_key: 'first pos',
    payee: 'Second cafe',
    category_id: 'shopping',
    source: 'actual',
    source_ref: 'old-transaction',
    decision_at: at,
  });
  expect(s.merchants.list()).toHaveLength(2);
  expect(s.merchants.find('FIRST-POS')).toMatchObject({
    id: one.id,
    payee: 'First cafe',
    category_id: 'food',
    conflict: 0,
  });
  expect(s.merchants.find('SECOND-POS')?.id).toBe(two.id);
});
