import { parseConfiguredSms, type ConsoleConfig } from './console-config.js';
import { resolveSmsSource } from './sms-source.js';
import { importIds, stableId } from './transaction-id.js';
import { DateTime } from 'luxon';
import type {
  ActualAdapter,
  Enricher,
  ParsedTransaction,
  ResolvedConfig,
  ResolvedAccount,
  SmsInput,
  AiSuggestion,
  ActualTransaction,
} from './types.js';
import { EventStore, type StoredEvent } from './db.js';
import { PARSER_REVISION } from './parser.js';
import { resolveAccount, resolveTransferAccount, resolveTransferTarget } from './routing.js';
import { MerchantResolver, merchantKey } from './merchant-resolver.js';
import { transactionNotes } from './transaction-notes.js';
import { merchantReviewReason } from './merchant-identity.js';
import { recheckMerchants } from './merchant-recheck.js';
import { restoreDeletedMessage } from './message-sync.js';
import { merchantClassificationCatalog } from './enricher.js';
import { messageArrivalTime } from './parsing/extractors.js';

const retryMs = [60_000, 300_000, 1_800_000, 7_200_000];
// Historical imports used the parsed SMS suffix. Keep that stable whenever a
// source identifier was present, only falling back to the resolved account.
export class Processor {
  private timer?: NodeJS.Timeout;
  private running = false;
  private merchantResolver: MerchantResolver;
  constructor(
    private store: EventStore,
    private actual: ActualAdapter,
    private ai: Enricher,
    private config: ResolvedConfig,
    private maxAttempts = 5,
    private minConfidence = 0.7,
    merchantResolver?: MerchantResolver,
    private consoleConfig?: ConsoleConfig,
    private canProcess: () => boolean = () => true,
  ) {
    this.merchantResolver = merchantResolver ?? new MerchantResolver(store, actual, config);
  }
  async withActualAccess<T>(work: () => Promise<T>): Promise<T> {
    if (this.running || !this.canProcess())
      throw new Error('Actual is busy or not ready. Refresh and try again.');
    this.running = true;
    try {
      return await work();
    } finally {
      this.running = false;
    }
  }
  isBusy() {
    return this.running;
  }
  setMinConfidence(value: number) {
    this.minConfidence = value;
  }
  refreshMappings() {
    return this.merchantResolver.refresh();
  }
  recheckMerchants() {
    return recheckMerchants(this.store, this.config);
  }
  start() {
    this.store.recover();
    this.store.replayParserRevision(PARSER_REVISION);
    this.timer = setInterval(() => void this.tick(), 500);
    void this.tick();
  }
  async stop() {
    if (this.timer) clearInterval(this.timer);
    while (this.running) await new Promise((r) => setTimeout(r, 20));
  }
  async tick() {
    if (this.running || !this.canProcess()) return;
    const event = this.store.claim();
    if (!event) return;
    this.running = true;
    try {
      await this.process(event);
    } catch (error) {
      const attempts = event.attempts + 1,
        message = error instanceof Error ? error.message : String(error);
      if (attempts < this.maxAttempts)
        this.store.update(event.id, 'queued', {
          attempts,
          error: message,
          nextAttemptAt: new Date(
            Date.now() + (retryMs[attempts - 1] ?? retryMs.at(-1)!),
          ).toISOString(),
        });
      else this.store.update(event.id, 'failed', { attempts, error: message });
    } finally {
      this.running = false;
    }
  }
  private async importTransactions(accountId: string, transactions: ActualTransaction[]) {
    const imported = await this.actual.importTransactions(accountId, transactions);
    if (imported.errors.length)
      throw new Error(imported.errors.map((error) => error.message).join('; '));
    for (const transaction of transactions)
      if (transaction.imported_payee && transaction.payee_name)
        this.store.recordMerchantImport(
          transaction.imported_id,
          transaction.payee_name,
          transaction.category,
        );
    return imported;
  }
  private observeCreditLimit(input: SmsInput, eventId: string) {
    if (!this.consoleConfig) return;
    const source = resolveSmsSource(input.sender ?? '', input.message, this.config.banks);
    if (source.type === 'unsupported') return;
    const limit =
      /(?:credit\s+limit|الحد\s+الائتماني|حد\s+ائتماني)\s*[:：]?\s*(?:SAR|SR|ر\.س)?\s*([\d٠-٩][\d٠-٩,.]*)/iu.exec(
        input.message,
      );
    if (!limit) return;
    const normalize = (value: string) =>
      value.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 1632));
    const alias = this.config.parsing.shared.fields.accountAlias
      ?.map((r) => r.exec(input.message)?.groups?.value)
      .find(Boolean);
    if (!alias) return;
    const accounts = this.config.accounts.filter(
      (a) => a.match.bank === source.bank && a.match.accountSuffixes?.includes(normalize(alias)),
    );
    const ids = [...new Set(accounts.map((a) => a.id))];
    if (
      ids.length !== 1 ||
      this.consoleConfig.seed(this.config).accounts.find((a) => a.id === ids[0])?.type !== 'credit'
    )
      return;
    const cents = Math.round(Number(normalize(limit[1]!).replaceAll(',', '')) * 100);
    const previous = this.consoleConfig.get<{ observedAt: string }>(`limit:${ids[0]}`);
    if (
      Number.isSafeInteger(cents) &&
      cents > 0 &&
      (!previous || Date.parse(previous.observedAt) <= Date.parse(input.receivedAt))
    )
      this.consoleConfig.set(`limit:${ids[0]}`, { cents, eventId, observedAt: input.receivedAt });
  }
  private async process(event: StoredEvent) {
    const input = JSON.parse(event.payload!) as SmsInput;
    const previous = event.parsed ? (JSON.parse(event.parsed) as ParsedTransaction) : undefined;
    // Parsed data is persisted immediately before import, including a worker
    // interrupted before its first attempt counter or Actual ID was saved.
    const pendingImport = previous;
    let result = parseConfiguredSms(
      input.message,
      input.receivedAt,
      this.config.banks,
      input.sender ?? '',
      this.config.parsing,
      this.consoleConfig?.templates() ?? [],
    );
    const manualRow = this.store.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='console_overrides'")
      .get()
      ? (this.store.db
          .prepare('SELECT value FROM console_overrides WHERE event_id=?')
          .get(event.id) as { value: string } | undefined)
      : undefined;
    const manual = manualRow
      ? (JSON.parse(manualRow.value) as {
          transaction: ParsedTransaction;
          accountId: string;
          categoryId?: string | null;
          merchant?: string;
          merchantId?: string;
        })
      : undefined;
    const templateCategory = manual ? undefined : result.templateCategory;
    if (manual) result = { type: 'transaction', transaction: manual.transaction };
    else if (pendingImport) result = { type: 'transaction', transaction: pendingImport };
    if (result.type !== 'ignored') this.observeCreditLimit(input, event.id);
    if (result.type === 'ignored' || result.type === 'needs_review') {
      this.store.recordEnrichment(event.id, 'not_applicable', {
        reason: result.type,
        parserReason: result.reason,
      });
      this.store.update(
        event.id,
        result.type === 'needs_review' &&
          ['unrecognized_template', 'malformed_notification'].includes(result.reason)
          ? 'unsupported_format'
          : result.type,
        {
          parserReason: result.reason,
          parserRevision: PARSER_REVISION,
        },
      );
      return;
    }
    // An interrupted legacy import may already have its principal in Actual.
    // Keep its date stable so a pending fee stays on the same day.
    const tx = {
      ...result.transaction,
      occurredAt:
        !manual && pendingImport ? pendingImport.occurredAt : messageArrivalTime(input.receivedAt),
    };
    const awaitingReceiver =
      !manual &&
      !pendingImport?.importAccountId &&
      tx.kind === 'transfer_in' &&
      !tx.accountAlias &&
      Boolean(tx.transferCounterpartyAlias);
    let account: ResolvedAccount | undefined;
    try {
      account = manual
        ? this.config.accounts.find((a) => a.id === manual.accountId)
        : pendingImport?.importAccountId
          ? this.config.accounts.find((a) => a.id === pendingImport.importAccountId)
          : resolveAccount(this.config.accounts, tx);
    } catch (error) {
      if (!awaitingReceiver) throw error;
    }
    if (!account && awaitingReceiver) {
      this.store.recordEnrichment(event.id, 'not_applicable', {
        reason: 'unmapped_receiving_account',
      });
      this.store.update(event.id, 'needs_review', {
        parserReason: 'unmapped_receiving_account',
        parserRevision: PARSER_REVISION,
      });
      return;
    }
    if (!account)
      throw new Error(
        `Unmapped account route: ${tx.bank}${tx.accountAlias ? ` suffix ${tx.accountAlias}` : ''}`,
      );
    delete tx.assumedFundingAccountId;
    let review = false;
    if (tx.balanceCents !== undefined) {
      if (tx.amountCents === null && tx.foreign) {
        const previous = this.store.previousBalance(account.key, tx.occurredAt);
        if (previous !== undefined) {
          const delta = tx.balanceCents - previous;
          const positive =
            tx.kind === 'refund' || tx.kind === 'transfer_in' || tx.kind === 'deposit';
          if (delta !== 0 && delta > 0 === positive) tx.amountCents = delta;
          else review = true;
        } else review = true;
      }
      this.store.addBalance(account.key, tx.occurredAt, tx.balanceCents, event.id);
    }
    if (tx.amountCents === null) {
      tx.amountCents = 0;
      review = true;
    }
    tx.importAccountId = account.id;
    tx.importIds = importIds(previous ?? tx, account.key);
    if (await restoreDeletedMessage(this.actual, this.store, event, tx, account)) return;
    this.store.update(event.id, 'processing', { parsed: tx, parserRevision: PARSER_REVISION });
    const isTransfer = ['transfer_in', 'transfer_out', 'card_payment'].includes(tx.kind);
    const transferTarget = isTransfer
      ? resolveTransferTarget(
          this.config.accounts,
          !manual && pendingImport?.importTransferAccountId !== undefined
            ? { ...tx, explicitTransferAccountId: pendingImport.importTransferAccountId }
            : tx,
        )
      : undefined;
    const canCategorize = !transferTarget;
    const merchantTransaction = ['purchase', 'refund', 'fee'].includes(tx.kind);
    let suggestion: AiSuggestion | null = null;
    if (!manual?.merchantId) this.store.observeMerchant(manual?.merchant ?? tx.payee);
    const sharedMerchant = manual?.merchantId
      ? this.store.merchants.get(manual.merchantId)
      : this.store.merchants.find(manual?.merchant ?? tx.payee);
    let selectedPayee = tx.payee;
    let selectedCategory: string | undefined = canCategorize
      ? (manual?.categoryId ??
        templateCategory ??
        (tx.kind === 'fee' ? this.config.bankFeesCategoryId : undefined))
      : undefined;
    if (manual?.categoryId === null) selectedCategory = undefined;
    const skippedReason = transferTarget
      ? 'linked_transfer'
      : manual?.categoryId === null
        ? 'reviewed_uncategorized'
        : selectedCategory
          ? 'preselected_category'
          : tx.kind === 'withdrawal'
            ? 'withdrawal'
            : sharedMerchant?.conflict
              ? 'merchant_conflict'
              : merchantReviewReason(tx.payee);
    if (!skippedReason) {
      const mapping = this.merchantResolver.lookup(tx.payee, manual?.merchantId);
      if (mapping) {
        if (!manual) selectedPayee = mapping.payee;
        selectedCategory = mapping.category_id;
        this.store.recordEnrichment(event.id, 'history_hit', {
          merchant: tx.payee,
          merchantKey: mapping.merchant_key,
          accountId: account.id,
          payee: mapping.payee,
          categoryId: mapping.category_id,
          source: mapping.source,
          sourceRef: mapping.source_ref,
          decisionAt: mapping.decision_at,
        });
      } else {
        const request = {
          merchant: tx.payee,
          location: input.location,
          occurredAt: tx.occurredAt,
          categories: this.config.eligibleCategories,
          lookupMerchant: merchantTransaction,
        };
        this.store.recordEnrichment(event.id, 'history_miss', {
          merchant: tx.payee,
          merchantKey: merchantKey(tx.payee),
          accountId: account.id,
        });
        const started = Date.now();
        const enrichment = await this.ai
          .enrich({
            ...request,
            merchants:
              merchantTransaction && !manual
                ? merchantClassificationCatalog(
                    this.store.merchants.list(),
                    this.config.eligibleCategories,
                  )
                : [],
          })
          .catch((error) => ({
            status: 'network_error' as const,
            durationMs: Date.now() - started,
            error: error instanceof Error ? error.message : String(error),
          }));
        if (enrichment.status === 'success') {
          suggestion = enrichment.suggestion;
          const applied = suggestion.confidence >= this.minConfidence;
          const payeeApplied =
            applied && !manual && merchantTransaction && !merchantReviewReason(suggestion.payee);
          if (payeeApplied) selectedPayee = suggestion.payee;
          if (applied) {
            selectedCategory = suggestion.categoryId;
            if (!manual?.merchantId)
              this.merchantResolver.learnSuggestion(
                account.id,
                tx.payee,
                { ...suggestion, payee: payeeApplied ? suggestion.payee : tx.payee },
                event.id,
              );
          }
          this.store.update(event.id, 'processing', { suggestion });
          this.store.recordEnrichment(event.id, applied ? 'llm_success' : 'llm_low_confidence', {
            request,
            result: bounded(enrichment),
            threshold: this.minConfidence,
            payeeApplied,
            ...(!payeeApplied && applied
              ? {
                  payeeReason: manual
                    ? 'reviewed_name_preserved'
                    : merchantTransaction
                      ? 'invalid_merchant_name'
                      : 'counterparty_name_preserved',
                }
              : {}),
            categoryApplied: applied,
          });
        } else {
          this.store.recordEnrichment(event.id, `llm_${enrichment.status}`, {
            request,
            result: bounded(enrichment),
            threshold: this.minConfidence,
          });
        }
      }
    } else {
      this.store.recordEnrichment(event.id, 'not_applicable', {
        reason: skippedReason,
        kind: tx.kind,
      });
    }
    if (manual?.categoryId && !manual.merchantId && canCategorize)
      this.store.putLocalMapping({
        account_id: account.id,
        merchant_key: merchantKey(manual.merchant ?? tx.payee),
        payee: tx.payee,
        category_id: manual.categoryId,
        source_ref: `console-review:${event.id}`,
        decision_at: new Date().toISOString(),
      });
    const merchant = this.store.merchants.find(manual?.merchant ?? tx.payee);
    if (canCategorize && merchant?.name_confirmed && !manual) selectedPayee = merchant.payee;
    if (canCategorize) tx.importCategoryId = selectedCategory ?? null;
    this.store.update(event.id, 'processing', { parsed: tx });
    const date = DateTime.fromISO(tx.occurredAt, { setZone: true }).toISODate()!;
    const notes = transactionNotes(tx, review);
    if (isTransfer) {
      const principal =
        tx.principalCents ?? (tx.amountCents < 0 ? tx.amountCents + tx.feeCents : tx.amountCents);
      if (transferTarget?.id === account.id)
        throw new Error('A transfer must name two different Actual accounts');
      const candidates = this.store
        .findTransferCounterparts(event.id, account.key, principal, tx.occurredAt)
        .filter((candidate) => {
          const priorEvent = this.store.get(candidate.event_id);
          if (!priorEvent?.parsed || !['imported', 'imported_review'].includes(priorEvent.status))
            return false;
          const prior = JSON.parse(priorEvent.parsed) as ParsedTransaction;
          if (!['transfer_in', 'transfer_out', 'card_payment'].includes(prior.kind)) return false;
          if (tx.explicitTransferAccountId === null || prior.explicitTransferAccountId === null)
            return false;
          const priorAccount = this.config.accounts.find((a) =>
            prior.importAccountId
              ? a.id === prior.importAccountId
              : a.key === candidate.source_alias,
          );
          if (!priorAccount || priorAccount.id === account.id) return false;
          if (
            prior.transferCounterpartyAlias &&
            prior.transferCounterpartyAlias !== tx.accountAlias &&
            resolveTransferAccount(this.config.accounts, prior.transferCounterpartyAlias)?.id !==
              account.id
          )
            return false;
          if (
            tx.transferCounterpartyAlias &&
            tx.transferCounterpartyAlias !== prior.accountAlias &&
            resolveTransferAccount(this.config.accounts, tx.transferCounterpartyAlias)?.id !==
              priorAccount.id
          )
            return false;
          const priorTarget =
            prior.importTransferAccountId !== undefined
              ? prior.importTransferAccountId
              : prior.importCategoryId === undefined
                ? resolveTransferTarget(this.config.accounts, prior)?.id
                : undefined;
          if (transferTarget && transferTarget.id !== priorAccount.id) return false;
          if (priorTarget && priorTarget !== account.id) return false;
          return transferTarget !== undefined || Boolean(priorTarget);
        });
      if (candidates.length > 1) {
        this.store.update(event.id, 'needs_review', {
          error:
            'Multiple transfer notifications match this message. Select its accounts in review.',
        });
        return;
      }
      const counterpart = candidates[0];
      const priorEvent = counterpart ? this.store.get(counterpart.event_id) : undefined;
      const prior = priorEvent?.parsed
        ? (JSON.parse(priorEvent.parsed) as ParsedTransaction)
        : undefined;
      const priorAccount = counterpart
        ? this.config.accounts.find((a) =>
            prior?.importAccountId
              ? a.id === prior.importAccountId
              : a.key === counterpart.source_alias,
          )
        : undefined;
      const priorLinked = Boolean(
        prior &&
        (prior.importTransferAccountId ??
          (prior.importCategoryId === undefined &&
            resolveTransferTarget(this.config.accounts, prior)?.id)),
      );
      let coveredByCounterpart = priorLinked;
      if (prior && priorAccount && priorEvent) {
        const rows = await this.actual.transactions(priorAccount.id, '1900-01-01', '9999-12-31');
        const priorIds = [
          stableId(prior, priorAccount.key),
          stableId(prior, priorAccount.key, 'principal'),
        ];
        const matches = rows.filter((row) =>
          priorEvent.actual_transaction_id
            ? row.id === priorEvent.actual_transaction_id
            : row.importedId && priorIds.includes(row.importedId),
        );
        const live = matches.length === 1 ? matches[0] : undefined;
        if (
          !live ||
          live.accountId !== priorAccount.id ||
          live.amount !== -principal ||
          live.isSplit ||
          (live.transferAccountId && live.transferAccountId !== account.id) ||
          (priorLinked && live.transferAccountId !== account.id)
        ) {
          this.store.update(event.id, 'needs_review', {
            error:
              'The counterpart transaction changed in Actual. Review the transfer before linking it.',
          });
          return;
        }
        if (!priorLinked) {
          if (!this.actual.linkTransfer) {
            this.store.update(event.id, 'needs_review', {
              error:
                'Actual transfer linking is unavailable. Review this transfer before importing it.',
            });
            return;
          }
          // A receipt can arrive before the debit that identifies its other
          // account. Actual creates the linked debit from the existing receipt.
          if (!live.transferAccountId) await this.actual.linkTransfer(live.id, account.id);
          prior.importTransferAccountId = account.id;
          delete prior.importCategoryId;
          coveredByCounterpart = true;
        }
        // Persist the successful SDK update before sync so a retry can reuse it.
        this.store.update(priorEvent.id, priorEvent.status, {
          parsed: prior,
          actualTransactionId: live.id,
        });
      }
      const target = coveredByCounterpart ? priorAccount : transferTarget;
      tx.importTransferAccountId = target?.id ?? null;
      tx.importCategoryId = target ? undefined : (selectedCategory ?? null);
      this.store.update(event.id, 'processing', { parsed: tx });
      if (!coveredByCounterpart) {
        const imported = await this.importTransactions(account.id, [
          {
            date,
            amount: principal,
            ...(target
              ? { payee: await this.actual.transferPayee(target.id) }
              : {
                  payee_name: selectedPayee,
                  imported_payee: tx.payee,
                  ...(selectedCategory ? { category: selectedCategory } : {}),
                }),
            notes,
            imported_id: stableId(tx, account.key, target ? 'principal' : 'main'),
          },
        ]);
        const actualTransactionId = imported.added[0] ?? imported.updated[0];
        if (actualTransactionId) this.store.update(event.id, 'processing', { actualTransactionId });
      }
      if (tx.feeCents) {
        const feeImport = await this.importTransactions(account.id, [
          {
            date,
            amount: -tx.feeCents,
            payee_name: 'Bank Fees',
            ...(target
              ? { category: this.config.bankFeesCategoryId }
              : selectedCategory
                ? { category: selectedCategory }
                : {}),
            notes,
            imported_id: stableId(tx, account.key, 'fee'),
          },
        ]);
        tx.importedFeeId = feeImport.added[0] ?? feeImport.updated[0] ?? tx.importedFeeId;
        this.store.update(event.id, 'processing', { parsed: tx });
      }
      // Leave candidates unmatched until Actual sync succeeds. Retries can then
      // reuse the recorded linked side without adding another transfer.
      await this.actual.sync();
      this.store.db.transaction(() => {
        this.store.recordTransfer(
          event.id,
          account.key,
          tx.transferCounterpartyAlias,
          principal,
          tx.occurredAt,
          counterpart?.event_id,
        );
        this.store.update(event.id, review ? 'imported_review' : 'imported');
      })();
      return;
    } else {
      const imported = await this.importTransactions(account.id, [
        {
          date,
          amount: tx.amountCents,
          payee_name: selectedPayee,
          imported_payee: tx.payee,
          category: selectedCategory,
          notes,
          imported_id: stableId(tx, account.key),
        },
      ]);
      const actualTransactionId = imported.added[0] ?? imported.updated[0];
      if (actualTransactionId) this.store.update(event.id, 'processing', { actualTransactionId });
    }
    if (!isTransfer) await this.actual.sync();
    this.store.update(event.id, review ? 'imported_review' : 'imported');
  }
}

function bounded(value: unknown): unknown {
  const serialized = JSON.stringify(value);
  return serialized.length <= 65_536
    ? value
    : { truncated: true, value: serialized.slice(0, 65_536) };
}
