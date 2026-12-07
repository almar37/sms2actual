import { createHash } from 'node:crypto';
import { DateTime } from 'luxon';
import type { EventStore, StoredEvent } from './db.js';
import type {
  ActualAdapter,
  HistoricalTransaction,
  ParsedTransaction,
  ResolvedConfig,
  ResolvedAccount,
  TxKind,
  SmsInput,
} from './types.js';
import { messageArrivalTime } from './parsing/extractors.js';
import { stableId } from './transaction-id.js';
import { merchantReviewReason } from './merchant-identity.js';
import { resolveAccount, resolveTransferTarget } from './routing.js';

export interface MessageEdit {
  kind: TxKind;
  accountId: string;
  amountCents: number;
  feeCents: number;
  payee: string;
  merchantId?: string;
  categoryId?: string | null;
  targetAccountId?: string;
  occurredAt: string;
  notes?: string;
}
export interface MessageActualState {
  revision: string;
  revisionWithoutPayee: string;
  principal: HistoricalTransaction;
  fee?: HistoricalTransaction;
  combinedFee: boolean;
  form: MessageEdit;
}
const isTransfer = (kind: TxKind) => ['transfer_in', 'transfer_out', 'card_payment'].includes(kind);
const revision = (principal: HistoricalTransaction, fee?: HistoricalTransaction) =>
  createHash('sha256')
    .update(JSON.stringify([principal, fee ?? null]))
    .digest('hex');

/** Import-time evidence also works while Actual is busy, offline, or unconfigured. */
export function hasImportedTransfer(
  store: EventStore,
  config: ResolvedConfig,
  event: StoredEvent,
): boolean {
  const tx = event.parsed ? (JSON.parse(event.parsed) as ParsedTransaction) : undefined;
  if (!tx || !isTransfer(tx.kind)) return false;
  if (tx.importTransferAccountId !== undefined) return Boolean(tx.importTransferAccountId);
  const legacyTarget = (row: StoredEvent | undefined) => {
    if (!row?.parsed || !['imported', 'imported_review'].includes(row.status)) return false;
    const parsed = JSON.parse(row.parsed) as ParsedTransaction;
    if (parsed.importTransferAccountId !== undefined)
      return Boolean(parsed.importTransferAccountId);
    // Before import outcomes were recorded, a transfer row plus an omitted
    // category snapshot identifies the linked branch of the importer.
    if (parsed.importCategoryId !== undefined) return false;
    try {
      return Boolean(resolveTransferTarget(config.accounts, parsed));
    } catch {
      return false;
    }
  };
  const pair = store.db
    .prepare('SELECT matched_event_id FROM transfers WHERE event_id=?')
    .get(event.id) as { matched_event_id: string | null } | undefined;
  if (!pair) return false;
  return (
    legacyTarget(event) ||
    Boolean(pair.matched_event_id && legacyTarget(store.get(pair.matched_event_id)))
  );
}

export interface MessageActualSnapshot {
  accounts: { id: string; name: string }[];
  rows: HistoricalTransaction[];
}

export async function readMessageActualSnapshot(
  actual: ActualAdapter,
): Promise<MessageActualSnapshot> {
  await actual.sync();
  const accounts = await actual.accounts();
  const rows = (
    await Promise.all(
      accounts.map((account) => actual.transactions(account.id, '1900-01-01', '9999-12-31')),
    )
  ).flat();
  return { accounts, rows };
}

/** Reattach retained ledger entries when a locally deleted SMS is submitted again. */
export async function restoreDeletedMessage(
  actual: ActualAdapter,
  store: EventStore,
  event: StoredEvent,
  tx: ParsedTransaction,
  account: ResolvedAccount,
): Promise<boolean> {
  const principalId = store.deletedLink(event.id);
  const archivedImports = store.deletedImportIds(event.id);
  const archivedIds = store.deletedTransactionIds(event.id);
  if (!principalId && !archivedImports.length && !archivedIds.length) return false;
  const { rows } = await readMessageActualSnapshot(actual);
  const retained = rows.filter(
    (row) =>
      row.id === principalId ||
      archivedIds.includes(row.id) ||
      (row.importedId !== undefined && archivedImports.includes(row.importedId)),
  );
  if (!retained.length) return false;
  const direct = retained.find((row) => row.id === principalId);
  const expectedAmount =
    tx.principalCents ??
    (isTransfer(tx.kind) && tx.amountCents !== null && tx.amountCents < 0
      ? tx.amountCents + tx.feeCents
      : tx.amountCents);
  const candidates = retained.filter(
    (row) => row.accountId === account.id && row.amount === expectedAmount,
  );
  const principal =
    direct?.accountId === account.id
      ? direct
      : (rows.find((row) => row.id === direct?.transferId && row.accountId === account.id) ??
        (candidates.length === 1 ? candidates[0] : undefined));
  if (!principal)
    throw new Error('Retained Actual entries cannot be linked unambiguously to the restored SMS');
  const fees = retained.filter(
    (row) =>
      row.id !== principal.id &&
      row.id !== principal.transferId &&
      row.accountId === account.id &&
      row.amount === -tx.feeCents,
  );
  const combinedFee =
    tx.feeCents && principal.amount === tx.amountCents && principal.amount !== tx.principalCents;
  if (fees.length > 1 || (tx.feeCents && !fees.length && !combinedFee))
    throw new Error('The retained Actual fee must be resolved before restoring this SMS');
  const fee = tx.feeCents ? fees[0] : undefined;
  if (tx.importIds) {
    if (principal.importedId) {
      tx.importIds.main = principal.importedId;
      tx.importIds.principal = principal.importedId;
    }
    if (fee?.importedId) tx.importIds.fee = fee.importedId;
  }
  tx.importedFeeId = fee?.id;
  tx.importCategoryId = principal.transferAccountId ? undefined : (principal.categoryId ?? null);
  tx.importTransferAccountId = principal.transferAccountId ?? null;
  store.db.transaction(() => {
    if (isTransfer(tx.kind)) {
      const pairs = store.db
        .prepare(
          'SELECT t.event_id FROM transfers t JOIN events e ON e.id=t.event_id WHERE t.event_id<>? AND (t.matched_event_id=? OR e.actual_transaction_id=?)',
        )
        .all(event.id, event.id, principal.transferId ?? '') as { event_id: string }[];
      if (pairs.length > 1)
        throw new Error('Multiple transfer messages reference the retained Actual entry');
      store.recordTransfer(
        event.id,
        account.key,
        tx.transferCounterpartyAlias,
        expectedAmount ?? 0,
        tx.occurredAt,
        pairs[0]?.event_id,
      );
    }
    store.update(event.id, 'imported', { parsed: tx, actualTransactionId: principal.id });
  })();
  return true;
}

/** Match only recorded transaction IDs or deterministic import IDs, never merchant/amount guesses. */
export async function readMessageActual(
  actual: ActualAdapter,
  store: EventStore,
  config: ResolvedConfig,
  event: StoredEvent,
  snapshot?: MessageActualSnapshot,
): Promise<MessageActualState> {
  if (!event.parsed) throw new Error('This message has no transaction details to link');
  const tx = JSON.parse(event.parsed) as ParsedTransaction;
  const { rows } = snapshot ?? (await readMessageActualSnapshot(actual));
  const override = store.db
    .prepare('SELECT value FROM console_overrides WHERE event_id=?')
    .get(event.id) as { value: string } | undefined;
  const account = override
    ? config.accounts.find((a) => a.id === JSON.parse(override.value).accountId)
    : resolveAccount(config.accounts, tx);
  const importIds = account
    ? [stableId(tx, account.key), stableId(tx, account.key, 'principal')]
    : [];
  let principal = event.actual_transaction_id
    ? rows.find((row) => row.id === event.actual_transaction_id)
    : undefined;
  if (event.actual_transaction_id && !principal)
    throw new Error('The linked transaction was deleted or its account is closed in Actual');
  if (!principal) {
    const matches = rows.filter((row) => row.importedId && importIds.includes(row.importedId));
    if (matches.length > 1) throw new Error('Multiple Actual transactions match this message');
    principal = matches[0];
  }
  // A second SMS for a linked transfer can refer to the opposite Actual entry.
  if (!principal) {
    const pair = store.db
      .prepare('SELECT matched_event_id FROM transfers WHERE event_id=?')
      .get(event.id) as { matched_event_id: string | null } | undefined;
    const other = pair?.matched_event_id ? store.get(pair.matched_event_id) : undefined;
    const deletedImports = pair?.matched_event_id
      ? store.deletedImportIds(pair.matched_event_id)
      : [];
    const archivedTransfers = rows.filter(
      (row) => row.transferId && row.importedId && deletedImports.includes(row.importedId),
    );
    if (archivedTransfers.length > 1)
      throw new Error('Multiple Actual transfer entries match the deleted SMS');
    const opposite =
      rows.find(
        (row) =>
          row.id ===
          (other?.actual_transaction_id ??
            (pair?.matched_event_id ? store.deletedLink(pair.matched_event_id) : undefined)),
      ) ?? archivedTransfers[0];
    principal = rows.find(
      (row) => row.id === opposite?.transferId && (!account || row.accountId === account.id),
    );
  }
  if (!principal)
    throw new Error('No corresponding Actual transaction was found. Nothing will be reimported');
  const feeImportIds = [
    account ? stableId(tx, account.key, 'fee') : '',
    `sms-edit:${event.id}:fee`,
  ];
  const fees = rows.filter((row) =>
    tx.importedFeeId
      ? row.id === tx.importedFeeId
      : row.importedId && feeImportIds.includes(row.importedId),
  );
  if (fees.length > 1) throw new Error('Multiple fee transactions match this message');
  const fee = fees[0];
  const combinedFee = Boolean(
    !fee &&
    tx.feeCents &&
    principal.amount === tx.amountCents &&
    principal.amount !== tx.principalCents,
  );
  if ((tx.importedFeeId || tx.feeCents) && !fee && !combinedFee)
    throw new Error('The linked fee transaction is missing in Actual');
  if (principal.isSplit || fee?.isSplit)
    throw new Error('Edit split transactions in Actual to preserve their individual splits');
  if (principal.amount === undefined || (fee && fee.amount === undefined))
    throw new Error('Actual did not return the transaction amount');
  const amount = principal.amount + (combinedFee && principal.amount < 0 ? tx.feeCents : 0);
  const kind: TxKind = principal.transferAccountId
    ? amount > 0
      ? 'transfer_in'
      : tx.kind === 'card_payment'
        ? 'card_payment'
        : 'transfer_out'
    : isTransfer(tx.kind)
      ? amount > 0
        ? 'transfer_in'
        : 'transfer_out'
      : amount > 0
        ? ['refund', 'deposit'].includes(tx.kind)
          ? tx.kind
          : 'refund'
        : ['purchase', 'fee', 'withdrawal'].includes(tx.kind)
          ? tx.kind
          : 'purchase';
  const input = event.payload ? (JSON.parse(event.payload) as SmsInput) : undefined;
  const occurredAt = input?.receivedAt
    ? messageArrivalTime(input.receivedAt)
    : DateTime.fromISO(
        `${principal.date}T${DateTime.fromISO(tx.occurredAt).setZone('Asia/Riyadh').toFormat('HH:mm:ss')}`,
        { zone: 'Asia/Riyadh' },
      ).toISO()!;
  return {
    revision: revision(principal, fee),
    revisionWithoutPayee: revision({ ...principal, payeeName: undefined }, fee),
    principal,
    fee,
    combinedFee,
    form: {
      kind,
      accountId: principal.accountId,
      amountCents: Math.abs(amount),
      feeCents: fee ? Math.abs(fee.amount!) : combinedFee ? tx.feeCents : 0,
      payee: principal.payeeName ?? tx.payee,
      categoryId: principal.categoryId,
      targetAccountId: principal.transferAccountId,
      occurredAt,
      notes: principal.notes ?? '',
    },
  };
}

export async function saveMessageActual(
  actual: ActualAdapter,
  store: EventStore,
  config: ResolvedConfig,
  event: StoredEvent,
  edit: MessageEdit,
  expectedRevision: string,
) {
  if (store.pendingDeletion(event.id))
    throw new Error('Finish deleting this message before editing it');
  if (!actual.updateTransactions) throw new Error('Actual transaction editing is unavailable');
  const state = await readMessageActual(actual, store, config, event);
  if (state.revision !== expectedRevision)
    throw new Error('The transaction changed in Actual. Reopen this message before saving');
  const occurredAt = state.form.occurredAt;
  const linked = isTransfer(edit.kind) && Boolean(edit.targetAccountId);
  if (edit.merchantId && !store.merchants.get(edit.merchantId))
    throw new Error('This merchant changed. Refresh the list before saving.');
  const positive = ['deposit', 'refund', 'transfer_in'].includes(edit.kind);
  const principalAmount = (positive ? 1 : -1) * edit.amountCents;
  const tx = JSON.parse(event.parsed!) as ParsedTransaction;
  let feeId = state.fee?.id;
  if (edit.feeCents && !feeId && (!state.combinedFee || linked)) {
    const imported = await actual.importTransactions(edit.accountId, [
      {
        date: occurredAt.slice(0, 10),
        amount: -edit.feeCents,
        payee_name: 'Bank Fees',
        category: linked ? config.bankFeesCategoryId : (edit.categoryId ?? undefined),
        notes: edit.notes ?? '',
        imported_id: `sms-edit:${event.id}:fee`,
      },
    ]);
    if (imported.errors.length)
      throw new Error(imported.errors.map((error) => error.message).join('; '));
    feeId = imported.added[0] ?? imported.updated[0];
    if (!feeId)
      throw new Error('Could not confirm the fee transaction in Actual. Reopen the message');
    // Keep the link even if a later update or sync fails, so retries cannot add another fee.
    tx.importedFeeId = feeId;
    store.update(event.id, event.status, { parsed: tx });
  }
  const categoryId = linked ? null : edit.categoryId || null;
  const updates = [
    {
      id: state.principal.id,
      accountId: edit.accountId,
      date: occurredAt.slice(0, 10),
      amount: state.combinedFee && !linked ? principalAmount - edit.feeCents : principalAmount,
      payeeName: edit.payee,
      transferAccountId: linked ? edit.targetAccountId : undefined,
      categoryId,
      notes: edit.notes ?? '',
    },
  ];
  if (feeId)
    updates.push({
      id: feeId,
      accountId: edit.accountId,
      date: occurredAt.slice(0, 10),
      amount: -edit.feeCents,
      payeeName: 'Bank Fees',
      transferAccountId: undefined,
      categoryId: linked ? config.bankFeesCategoryId : categoryId,
      notes: edit.notes ?? '',
    });
  await actual.updateTransactions(updates);
  await actual.sync();
  const transaction: ParsedTransaction = {
    ...tx,
    bank: config.accounts.find((a) => a.id === edit.accountId)!.match.bank,
    kind: edit.kind,
    amountCents: principalAmount - edit.feeCents,
    principalCents: isTransfer(edit.kind) ? principalAmount : undefined,
    feeCents: edit.feeCents,
    payee: edit.payee,
    occurredAt,
    note: edit.notes ?? '',
    foreign: undefined,
    balanceCents: undefined,
    explicitTransferAccountId: isTransfer(edit.kind) ? edit.targetAccountId || null : undefined,
    transferCounterpartyAlias: undefined,
    billPaymentIdentifier: undefined,
    cardPaymentReceived: undefined,
    assumedFundingAccountId: undefined,
    importCategoryId: categoryId,
    importTransferAccountId: linked ? edit.targetAccountId : null,
    importedFeeId: feeId,
  };
  store.db.transaction(() => {
    const selectedMerchant = edit.merchantId
      ? store.merchants.get(edit.merchantId)
      : store.merchants.list().find((merchant) => merchant.payee === edit.payee);
    const changed =
      edit.payee !== state.form.payee ||
      (edit.categoryId || null) !== (state.form.categoryId || null);
    const merchant =
      !linked && edit.payee && !merchantReviewReason(edit.payee) && (!selectedMerchant || changed)
        ? store.merchants.review(
            selectedMerchant?.id,
            edit.payee,
            edit.categoryId === undefined ? undefined : edit.categoryId || null,
          )
        : linked
          ? undefined
          : selectedMerchant;
    store.db
      .prepare(
        'INSERT INTO console_overrides(event_id,value) VALUES(?,?) ON CONFLICT(event_id) DO UPDATE SET value=excluded.value',
      )
      .run(
        event.id,
        JSON.stringify({
          transaction,
          accountId: edit.accountId,
          categoryId: edit.categoryId,
          merchant: edit.payee,
          merchantId: merchant?.id,
        }),
      );
    store.update(event.id, 'imported', {
      parsed: transaction,
      actualTransactionId: state.principal.id,
    });
    store.recordEnrichment(event.id, 'user_actual_update', {
      categoryId,
      transactionId: state.principal.id,
      feeTransactionId: feeId,
    });
  })();
}
