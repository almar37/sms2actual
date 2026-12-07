import { describe, expect, it } from 'vitest';
import { parseConfiguredSms, templateSchema, type MessageTemplate } from '../src/console-config.js';
import { banks, parsing } from './fixtures/banks.js';

const receivedAt = '2026-11-29T12:00:00+03:00';
const template = (overrides: Partial<MessageTemplate> = {}): MessageTemplate => ({
  id: 'incoming',
  name: 'Incoming transfers',
  bank: 'sab',
  kind: 'transfer_in',
  flaggedStrings: ['Funds received', 'Payment credited'],
  pattern: '',
  enabled: true,
  ...overrides,
});
const parse = (message: string, templates: MessageTemplate[], preview = false) =>
  parseConfiguredSms(message, receivedAt, banks, 'SAB', parsing, templates, preview);

describe('phrase-first message routing', () => {
  it.each(['Funds received', 'PAYMENT   CREDITED'])(
    'classifies either phrase and extracts incoming account roles for %s',
    (phrase) => {
      expect(parse(`${phrase} From: 5202 To: 4101 Amount: SAR 15.00`, [template()])).toMatchObject({
        type: 'transaction',
        templateId: 'incoming',
        transaction: {
          kind: 'transfer_in',
          accountAlias: '4101',
          transferCounterpartyAlias: '5202',
          amountCents: 1500,
          payee: '',
        },
      });
    },
  );

  it('prioritizes ignored phrases without requiring an amount or extraction pattern', () => {
    const ignored = template({ id: 'ignore', kind: 'ignored', flaggedStrings: ['Do not import'] });
    expect(parse('Funds received Do not import card 4101', [template(), ignored])).toMatchObject({
      type: 'ignored',
      reason: 'flagged_string',
      templateId: 'ignore',
    });
    expect(parse('Funds received Do not import card 4101', [ignored, template()])).toMatchObject({
      type: 'ignored',
    });
    expect(templateSchema.safeParse(ignored).success).toBe(true);
    expect(templateSchema.safeParse({ ...ignored, flaggedStrings: [] }).success).toBe(false);
  });

  it.each(['\\n', '\u200f'])('rejects a flagged phrase that normalizes to empty: %s', (phrase) => {
    const ignored = template({ kind: 'ignored', flaggedStrings: [phrase] });
    expect(templateSchema.safeParse(ignored).success).toBe(false);
    expect(parse('Purchase card 4101 Amount: SAR 15 at Coffee', [ignored]).type).toBe(
      'transaction',
    );
  });

  it('keeps built-in ignored messages ahead of custom transaction rules', () => {
    expect(parse('OTP Funds received From: 5202 To: 4101 Amount: SAR 15', [template()])).toEqual({
      type: 'ignored',
      reason: 'otp_or_login',
    });
  });

  it('keeps conflicting classes and malformed extraction under review', () => {
    expect(
      parse('Funds received From: 5202 To: 4101 Amount: SAR 15', [
        template(),
        template({ id: 'outgoing', kind: 'transfer_out' }),
      ]),
    ).toEqual({ type: 'needs_review', reason: 'ambiguous_template', messageClass: null });
    expect(
      parse('Funds received Purchase card 4101 Amount: SAR 15 at Coffee', [
        template({ pattern: 'Funds received {amount} from {to} to {suffix}' }),
      ]),
    ).toEqual({
      type: 'needs_review',
      reason: 'malformed_notification',
      messageClass: 'transfer_in',
    });
  });

  it('requires a previewed draft to match even if built-in parsing recognizes the message', () => {
    expect(parse('Purchase card 4101 Amount: SAR 15 at Coffee', [template()], true)).toEqual({
      type: 'needs_review',
      reason: 'malformed_notification',
    });
  });

  it('retains legacy templates with normalized transport newlines and direction marks', () => {
    const legacy = template({
      kind: 'purchase',
      flaggedStrings: undefined,
      pattern: 'Receipt\\nSAR {amount} at {merchant}\\ncard {suffix}',
    });
    expect(parse('Receipt\nSAR 15 at Coffee\ncard \u200f4101', [legacy])).toMatchObject({
      type: 'transaction',
      transaction: { amountCents: -1500, accountAlias: '4101', payee: 'Coffee' },
    });
  });
});

describe('saved Al Rajhi SADAD templates', () => {
  const sadad = template({
    id: 'sadad',
    name: 'AlRajhi Sadad',
    bank: 'alrajhi',
    kind: 'purchase',
    flaggedStrings: undefined,
    pattern:
      'سداد فاتورة\nمن:{suffix}\nمبلغ:{sar} {amount}\nمفوتر:002\nالخدمة:{merchant}\nالفاتورة:{variable}\n{date}',
  });
  const message = (currency: string, invoice: string) =>
    `سداد فاتورة\nمن:1234\nمبلغ:${currency} 206.67\nمفوتر:002\nالخدمة:الشركة السعودية للكهرباء\nالفاتورة:${invoice}\n\u061c7/12/26 08:33`;
  const parseSadad = (raw: string) =>
    parseConfiguredSms(raw, receivedAt, banks, 'AlRajhiBank', parsing, [sadad], true);

  it.each([
    ['SR', '000123456789'],
    ['SAR', '987654321012'],
    ['sar', '٠٠١٢٣٤٥٦٧٨٩٠'],
    ['SAR', 'INV-987654'],
  ])('matches %s with invoice %s using the same saved template', (currency, invoice) => {
    const result = parseSadad(message(currency, invoice));
    expect(result).toMatchObject({
      type: 'transaction',
      templateId: 'sadad',
      transaction: {
        bank: 'alrajhi',
        kind: 'purchase',
        amountCents: -20667,
        accountAlias: '1234',
        payee: 'الشركة السعودية للكهرباء',
        occurredAt: '2026-11-29T12:00:00.000+03:00',
      },
    });
    if (result.type === 'transaction') {
      expect(result.transaction).not.toHaveProperty('variable');
      expect(result.transaction).not.toHaveProperty('sar');
    }
  });

  it.each([
    ['USD', '000123456789'],
    ['SAR', 'one\ntwo'],
    ['SAR', ''],
    ['SAR', '1'.repeat(301)],
  ])('holds malformed %s / %s messages for review', (currency, invoice) => {
    expect(parseSadad(message(currency, invoice))).toMatchObject({
      type: 'needs_review',
      reason: 'malformed_notification',
    });
  });
});
