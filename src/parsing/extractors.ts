import { DateTime } from 'luxon';
import type { CompiledFields, Field } from './config.js';
const arabicDigits = '٠١٢٣٤٥٦٧٨٩';

/** The SMS inbox receipt time remains stable across retries and later imports. */
export function messageArrivalTime(receivedAt: string): string {
  return DateTime.fromISO(receivedAt).setZone('Asia/Riyadh').toISO()!;
}

/** Preserve merchant spelling and field boundaries; normalize transport escaping only. */
export function normalizeMessage(value: string): string {
  return value
    .replace(/\\r\\n|\\n|\\r|\r\n?/g, '\n')
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .split('\n')
    .map((line) => line.replace(/[^\S\n]+/g, ' ').trim())
    .join('\n')
    .trim();
}

export function normalizeText(value: string): string {
  return value
    .replace(/[٠-٩]/g, (digit) => String(arabicDigits.indexOf(digit)))
    .replace(/\u066b/g, '.')
    .replace(/[\u066c,]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function money(value?: string): number | undefined {
  if (!value) return;
  const number = Number(normalizeText(value));
  return Number.isFinite(number) ? Math.round(number * 100) : undefined;
}

export function extractNumericReference(value?: string): string | undefined {
  if (!value) return;
  const text = normalizeText(value);
  const iban = text.match(/\bSA\d{2}(?:\s*\d){20}(?!\d)/iu)?.[0];
  if (iban) return iban.replace(/\s/gu, '').slice(-4);
  const digits = text.match(/\d{3,}/u)?.[0];
  if (!digits) return;
  return digits.length <= 6 ? digits : digits.slice(-4);
}

export function extractDisplayName(value?: string): string | undefined {
  if (!value) return;
  const name = value
    .replace(/\bSA\d{2}[A-Z0-9]{8,}\b/giu, '')
    .replace(/(?:\*|x)+\d+/giu, '')
    .replace(/\d+/gu, '')
    .replace(/\s+/gu, ' ')
    .replace(/^[-:;؛–— ]+|[-:;؛–— ]+$/gu, '')
    .trim();
  if (/^(?:account|acct|a\/c|card|حساب|الحساب|بطاقة)$/iu.test(name)) return;
  return /[A-Za-z\u0600-\u06ff]/u.test(name) ? name : undefined;
}

export function createExtractors(fields: CompiledFields) {
  const groups = (text: string, field: Field) => {
    for (const pattern of fields[field] ?? []) {
      const match = pattern.exec(text);
      if (match) return match.groups;
    }
  };
  const value = (text: string, field: Field) => groups(text, field)?.value?.trim();
  return {
    value,
    extractAmount: (text: string, field: Field) => money(value(text, field)),
    extractSarEquivalent: (text: string) => money(value(text, 'sarEquivalent')),
    extractAccountAlias: (text: string) => value(text, 'accountAlias'),
    extractAccountAliases: (text: string) =>
      (fields.accountAliases ?? []).flatMap((pattern) =>
        [...text.matchAll(new RegExp(pattern.source, pattern.flags + 'g'))].flatMap((match) =>
          match.groups?.value ? [match.groups.value.trim()] : [],
        ),
      ),
    extractLabelledValue: value,
    extractBiller: (text: string) => ({
      identifier: extractNumericReference(value(text, 'biller')),
      name: extractDisplayName(value(text, 'biller')),
    }),
    extractForeignAmount: (text: string) => {
      const match = groups(text, 'foreign');
      if (!match) return;
      const rawAmount = match.amount ?? match.trailingAmount;
      if (!rawAmount?.trim()) return;
      const amount = Number(rawAmount);
      const currency = match.currency ?? match.trailingCurrency;
      return Number.isFinite(amount) && currency
        ? { amount, currency: currency.toUpperCase() }
        : undefined;
    },
    extractMerchant: (text: string) => {
      for (const pattern of fields.merchant ?? []) {
        const values = [...text.matchAll(new RegExp(pattern.source, pattern.flags + 'g'))]
          .map((match) => match.groups?.value?.trim())
          .filter((name) => name !== undefined && name !== '');
        if (values.length) return new Set(values).size === 1 ? values[0] : undefined;
      }
    },
    isCashback: (text: string) => (fields.cashback ?? []).some((p) => p.test(text)),
  };
}
