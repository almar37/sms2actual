import { createHash } from 'node:crypto';
import type { ParsedTransaction } from './types.js';
export function stableId(
  tx: ParsedTransaction,
  accountKey: string,
  suffix: 'main' | 'principal' | 'fee' = 'main',
) {
  return (
    tx.importIds?.[suffix] ??
    'sms:' +
      createHash('sha256')
        .update(
          [
            tx.bank,
            tx.accountAlias ?? accountKey,
            tx.kind,
            tx.occurredAt,
            tx.amountCents,
            tx.payee,
            suffix,
          ].join('|'),
        )
        .digest('hex')
  );
}

export function importIds(tx: ParsedTransaction, accountKey: string) {
  return (
    tx.importIds ?? {
      main: stableId(tx, accountKey),
      principal: stableId(tx, accountKey, 'principal'),
      fee: stableId(tx, accountKey, 'fee'),
    }
  );
}
