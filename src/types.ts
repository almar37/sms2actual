export type EventStatus =
  | 'queued'
  | 'processing'
  | 'imported'
  | 'ignored'
  | 'needs_review'
  | 'unsupported_format'
  | 'imported_review'
  | 'failed';

export interface Location {
  latitude: number;
  longitude: number;
  accuracyMeters?: number;
}
export interface SmsInput {
  eventId?: string;
  sender?: string;
  message: string;
  receivedAt: string;
  location?: Location;
}
export interface InboxCheckpoint {
  date: number;
  rowId: number;
}
export interface InboxSyncRow {
  rowId: number;
  date: number;
  sender: string | null;
  message: string | null;
}
export type InboxSyncOutcome = 'queued' | 'duplicate' | 'unsupported' | 'empty';
export type TxKind =
  | 'purchase'
  | 'refund'
  | 'withdrawal'
  | 'transfer_in'
  | 'transfer_out'
  | 'card_payment'
  | 'deposit'
  | 'fee';
export type Bank = string;
export interface BankConfig {
  id: Bank;
  templates?: string[];
  name: string;
  senders: string[];
  /** Legacy sender-optional messages only; never overrides a named sender. */
  messageAliases: string[];
  disposition: 'import' | 'needs_review';
}

export interface ParsedTransaction {
  /** Actual account selected when the first import attempt started. */
  importAccountId?: string;
  bank: Bank;
  kind: TxKind;
  accountAlias?: string;
  amountCents: number | null;
  principalCents?: number;
  feeCents: number;
  payee: string;
  occurredAt: string;
  balanceCents?: number;
  foreign?: { currency: string; amount: number };
  note: string;
  transferCounterpartyAlias?: string;
  /** Identifier extracted specifically from a Biller/مفوتر field. */
  billPaymentIdentifier?: string;
  /** The notification confirms a repayment received by the credit card. */
  cardPaymentReceived?: boolean;
  /** Snapshot of the configured funding default used for this payment. */
  assumedFundingAccountId?: string;
  /** An account ID creates a linked transfer; null explicitly selects an external counterparty. */
  explicitTransferAccountId?: string | null;
  /** Category sent on import; null means explicitly uncategorized, absent means not recorded. */
  importCategoryId?: string | null;
  /** Actual import outcome, retained so linked transfers never require a category. */
  importTransferAccountId?: string | null;
  importedFeeId?: string;
  /** Persist before the first Actual call so retries retain their original import identity. */
  importIds?: { main: string; principal: string; fee: string };
}

export interface AccountConfig {
  actualName: string;
  match: {
    bank: Bank;
    accountSuffixes?: string[];
    /** Identifiers used only when this account is the destination of a transfer. */
    transferIdentifiers?: string[];
    /** Biller identifiers that route a bill payment to this account. */
    billPaymentIdentifiers?: string[];
    transactionKinds?: TxKind[];
    hasBalance?: boolean;
  };
}
export interface AppConfigFile {
  accounts: AccountConfig[];
  creditCardPaymentFundingAccount?: string;
  bankFeesCategory: string;
  eligibleCategories?: string[];
}
export interface ResolvedConfig {
  banks: BankConfig[];
  parsing: import('./parsing/config.js').ParserConfig;
  accounts: ResolvedAccount[];
  creditCardPaymentFundingAccount?: { id: string; name: string };
  bankFeesCategoryId: string;
  eligibleCategories: { id: string; name: string }[];
}
export interface ResolvedAccount {
  key: string;
  fundingAccountId?: string;
  id: string;
  name: string;
  match: AccountConfig['match'];
}
export interface ActualTransaction {
  date: string;
  amount: number;
  payee_name?: string;
  imported_payee?: string;
  payee?: string;
  category?: string;
  notes?: string;
  imported_id: string;
  cleared?: boolean;
}
export interface ActualCategory {
  id: string;
  name: string;
  groupName?: string;
  isIncome?: boolean;
  hidden?: boolean;
}
export interface HistoricalTransaction {
  id: string;
  accountId: string;
  date: string;
  payeeName?: string;
  importedPayee?: string;
  categoryId?: string;
  importedId?: string;
  transferId?: string;
  transferAccountId?: string;
  notes?: string;
  isSplit?: boolean;
  amount?: number;
}
export interface ActualTransactionUpdate {
  id: string;
  accountId: string;
  date: string;
  amount: number;
  payeeName: string;
  transferAccountId?: string;
  categoryId: string | null;
  notes: string;
}
export interface ImportResult {
  added: string[];
  updated: string[];
  errors: { message: string }[];
}
export interface ActualAdapter {
  initialize(): Promise<void>;
  serverVersion(): Promise<string>;
  shutdown(): Promise<void>;
  sync(): Promise<void>;
  accounts(): Promise<{ id: string; name: string }[]>;
  categories(): Promise<ActualCategory[]>;
  accountBalance?(accountId: string, throughDate?: string): Promise<number>;
  transactions(
    accountId: string,
    startDate: string,
    endDate: string,
    limit?: number,
  ): Promise<HistoricalTransaction[]>;
  deleteTransactions?(transactionIds: string[]): Promise<void>;
  updatePayees?(transactionIds: string[], payeeName: string): Promise<void>;
  updateTransactions?(updates: ActualTransactionUpdate[]): Promise<void>;
  linkTransfer?(transactionId: string, targetAccountId: string): Promise<void>;
  transferPayee(accountId: string): Promise<string>;
  importTransactions(accountId: string, transactions: ActualTransaction[]): Promise<ImportResult>;
}
export interface AiSuggestion {
  merchantId?: string;
  payee: string;
  categoryId: string;
  confidence: number;
  reason: string;
}
export interface ClassificationMerchant {
  id: string;
  payee: string;
  identifiers: string[];
  categoryId?: string;
}
export interface MerchantSearchResult {
  status:
    | 'success'
    | 'empty'
    | 'skipped'
    | 'http_error'
    | 'invalid_response'
    | 'timeout'
    | 'network_error';
  query: string;
  durationMs: number;
  httpStatus?: number;
  results?: { title: string; url: string; description: string }[];
  error?: string;
}
export interface Enricher {
  enrich(input: {
    merchant: string;
    location?: Location;
    occurredAt: string;
    categories: { id: string; name: string }[];
    merchants?: ClassificationMerchant[];
    /** Public search is for merchant descriptors, never personal transfer counterparties. */
    lookupMerchant?: boolean;
  }): Promise<EnrichmentResult>;
}

export type EnrichmentResult = (
  | {
      status: 'success';
      suggestion: AiSuggestion;
      model: string;
      durationMs: number;
      httpStatus: number;
      response: unknown;
    }
  | {
      status:
        | 'http_error'
        | 'invalid_response'
        | 'timeout'
        | 'network_error'
        | 'disabled'
        | 'no_categories';
      model?: string;
      durationMs: number;
      httpStatus?: number;
      response?: unknown;
      error?: string;
    }
) & { merchantSearch?: MerchantSearchResult };
