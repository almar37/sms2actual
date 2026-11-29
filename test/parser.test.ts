import { banks, parsing } from './fixtures/banks.js';
import { describe, expect, it } from 'vitest';
import { normalizeText, PARSER_REVISION, parseSms } from '../src/parser.js';
import { smsFixtures } from './fixtures/sms.js';
import { sevenGramMessage, sevenGramReceivedAt } from './fixtures/alrajhi-compact-pos.js';

describe('SMS parser fixture corpus', () => {
  it.each(smsFixtures)('$provenance: $name', ({ sender, message, receivedAt, expected }) => {
    expect(parseSms(message, receivedAt, banks, sender, parsing)).toStrictEqual(expected);
  });

  it('tracks the parser release represented by the corpus', () => {
    expect(PARSER_REVISION).toBe(19);
  });
});

describe('SMS normalization', () => {
  it('normalizes Arabic digits and separators', () => {
    expect(normalizeText('١٬٢٣٤٫٥٦')).toBe('1234.56');
  });
});

describe('routing identifier regressions', () => {
  it('does not interpret By inside Ruby as an account label', () => {
    expect(
      parseSms(
        'Purchase at Ruby 1234 Amount: SAR 10 Card:2393',
        '2026-08-22T10:00:00Z',
        banks,
        'SAB',
        parsing,
      ),
    ).toMatchObject({ type: 'transaction', transaction: { accountAlias: '2393' } });
  });
  it.each(['IBAN:', 'To:'])('preserves a grouped IBAN suffix in %s', (label) => {
    expect(
      parseSms(
        `Outgoing transfer From: 5202 ${label} SA03 8000 0000 6080 1016 7404 Bank 123 Amount: SAR 100`,
        '2026-08-22T10:00:00Z',
        banks,
        'SAB',
        parsing,
      ),
    ).toMatchObject({ type: 'transaction', transaction: { transferCounterpartyAlias: '7404' } });
  });
});

describe('Al Rajhi transfers between owned accounts', () => {
  it('extracts the debit account and destination from the own-account notification', () => {
    expect(
      parseSms(
        'حوالة بين حساباتك\nمبلغ:SR 1\nمن:7900\nالى:0131\n26/11/5 21:09',
        '2026-11-05T18:09:41.561Z',
        banks,
        'AlRajhiBank',
        parsing,
      ),
    ).toMatchObject({
      type: 'transaction',
      transaction: {
        kind: 'transfer_out',
        accountAlias: '7900',
        transferCounterpartyAlias: '0131',
        amountCents: -100,
        occurredAt: '2026-11-05T21:09:41.561+03:00',
      },
    });
  });
  it('holds an own-account notification without a destination for review', () => {
    expect(
      parseSms(
        'حوالة بين حساباتك مبلغ:SR 1 من:7900',
        '2026-11-05T18:09:41.561Z',
        banks,
        'AlRajhiBank',
        parsing,
      ),
    ).toMatchObject({ type: 'needs_review', reason: 'malformed_notification' });
  });
});

describe('Al Rajhi compact online purchases', () => {
  // Synthetic values preserve the bank's wording and escaped line breaks.
  const message =
    'شراء إنترنت بـSR 42.35 \\nعبر4187;فيزا\\nلـAmazon sa\\nرصيد:1234.56 SR\\n؜5/11/26 21:34';
  const receivedAt = '2026-11-05T18:34:29.264Z';
  const parse = (sms: string) => parseSms(sms, receivedAt, banks, 'AlRajhiBank', parsing);

  it.each([
    ['literal newline escapes', message],
    ['newlines', message.replaceAll('\\n', '\n')],
    ['CRLF', message.replaceAll('\\n', '\r\n')],
    [
      'Arabic digits and separators',
      message.replace('42.35', '٤٢٫٣٥').replace('1234.56', '١٬٢٣٤٫٥٦'),
    ],
  ])('extracts purchase details with %s', (_name, sms) => {
    expect(parse(sms!)).toMatchObject({
      type: 'transaction',
      transaction: {
        bank: 'alrajhi',
        kind: 'purchase',
        accountAlias: '4187',
        amountCents: -4235,
        principalCents: -4235,
        feeCents: 0,
        balanceCents: 123456,
        payee: 'Amazon sa',
        occurredAt: '2026-11-05T21:34:29.264+03:00',
      },
    });
  });

  it.each(['\n', '\\n', '\r\n', '\\r\\n'])(
    'bounds the merchant without a balance using %j',
    (newline) => {
      const sms = ['شراء إنترنت بـSR 42.35', 'عبر4187;فيزا', 'لـAmazon sa', '5/11/26 21:34'].join(
        newline,
      );
      expect(parse(sms)).toMatchObject({
        type: 'transaction',
        transaction: { payee: 'Amazon sa', amountCents: -4235 },
      });
    },
  );

  it.each([
    ['missing amount', message.replace('SR 42.35', 'SR')],
    ['foreign amount', message.replace('SR 42.35', 'USD 42.35')],
    ['invalid amount', message.replace('42.35', '42.355')],
    ['missing card', message.replace('4187', '')],
    ['invalid card', message.replace('4187', '418712345')],
    ['missing merchant', message.replace('لـAmazon sa', '')],
    ['empty merchant with literal escapes', message.replace('Amazon sa', '')],
    ['empty merchant with newlines', message.replace('Amazon sa', '').replaceAll('\\n', '\n')],
  ])('holds a notification with %s for review', (_name, sms) => {
    expect(parse(sms!)).toStrictEqual({ type: 'needs_review', reason: 'malformed_notification' });
  });
});

describe('Al Rajhi merchant integrity', () => {
  const parse = (sms: string) =>
    parseSms(sms, '2026-11-07T19:09:21.169Z', banks, 'AlRajhiBank', parsing);
  it.each(['\n', '\\n', '\r\n', '\\r\\n'])('parses Arabic POS with %j', (newline) => {
    const sms = [
      'شراء عبر نقاط البيع',
      'بطاقة:8077 ;فيزا',
      'لدى:MYSR*Jahe',
      'مبلغ:٧٧٫٥ SAR',
      'رصيد:٢٠٬٠٢٠٫٨٨ SAR',
      '؜7/11/26 22:09',
    ].join(newline);
    expect(parse(sms)).toMatchObject({
      type: 'transaction',
      transaction: { payee: 'MYSR*Jahe', amountCents: -7750, balanceCents: 2002088 },
    });
  });
  it.each(['SHOP COUNTRY MARKET', 'Coffee, Books & Co.', 'متجر في الرياض', 'متجر ٢٤'])(
    'preserves %s exactly',
    (merchant) => {
      expect(
        parse(`POS Purchase\nCard:8077;Visa\nAt:${merchant}\nAmount:SAR 20\nBalance:SAR 100`),
      ).toMatchObject({
        type: 'transaction',
        transaction: { payee: merchant, amountCents: -2000 },
      });
    },
  );
  it.each(['Online Purchase', 'Reverse Transaction', 'شراء عبر نقاط البيع', 'عكس عملية'])(
    'requires a merchant for %s',
    (header) => {
      for (const merchant of [
        '',
        'At:\n',
        'لدى:\n',
        'At:Unknown merchant\n',
        'At:5/11/26 21:34\n',
        'At:٥/١١/٢٦ ٢١:٣٤\n',
        'At:Amount:SAR 20\n',
        'At:One\nAt:Two\n',
      ]) {
        expect(
          parse(`${header}\nCard:8077;Visa\n${merchant}Amount:SAR 20\nBalance:SAR 100`),
        ).toEqual({ type: 'needs_review', reason: 'malformed_notification' });
      }
    },
  );
  it('uses delimited fields on a single line without truncating label words in the name', () => {
    expect(
      parse('Online Purchase Card:8077;Visa At:SHOP COUNTRY MARKET Amount:SAR 20 Balance:SAR 100'),
    ).toMatchObject({ type: 'transaction', transaction: { payee: 'SHOP COUNTRY MARKET' } });
  });
  it('preserves a refund merchant across transport formats', () => {
    for (const newline of ['\n', '\\n', '\r\n'])
      expect(
        parse(
          [
            'Reverse Transaction',
            'By:2393;Visa',
            'At:Coffee, Books & Co.',
            'Amount:SAR 20',
            '5/11/26 21:34',
          ].join(newline),
        ),
      ).toMatchObject({
        type: 'transaction',
        transaction: { kind: 'refund', payee: 'Coffee, Books & Co.', amountCents: 2000 },
      });
  });
});

describe('Al Rajhi compact Google Pay POS purchases', () => {
  const parse = (sms: string) => parseSms(sms, sevenGramReceivedAt, banks, 'AlRajhiBank', parsing);

  it.each(['\n', '\\n', '\r\n', '\\r\\n', ' '])(
    'captures the reported Seven Gram message with %j separators',
    (separator) => {
      expect(parse(sevenGramMessage.replaceAll('\n', separator))).toMatchObject({
        type: 'transaction',
        transaction: {
          bank: 'alrajhi',
          kind: 'purchase',
          accountAlias: '2271',
          amountCents: -1200,
          principalCents: -1200,
          feeCents: 0,
          payee: 'Seven Gram',
          occurredAt: '2026-11-09T23:17:00.000+03:00',
        },
      });
    },
  );

  it.each([
    ['Arabic digits', sevenGramMessage.replace('2271', '٢٢٧١').replace('12 SR', '١٢ SR'), -1200],
    ['decimal amount', sevenGramMessage.replace('12 SR', '١٢٫٥٠ SR'), -1250],
    ['currency before amount', sevenGramMessage.replace('12 SR', 'SAR 12.50'), -1250],
    [
      'case and field punctuation',
      sevenGramMessage.replace('PoS', 'POS').replace('عبر2271;', 'عبر:***2271؛'),
      -1200,
    ],
  ] as const)(
    'accepts %s without including the payment method in the merchant',
    (_name, sms, amountCents) => {
      expect(parse(sms)).toMatchObject({
        type: 'transaction',
        transaction: {
          accountAlias: '2271',
          payee: 'Seven Gram',
          amountCents,
        },
      });
    },
  );

  it.each([
    ['missing amount', sevenGramMessage.replace('بـ12 SR', '')],
    ['missing currency', sevenGramMessage.replace('12 SR', '12')],
    ['foreign currency', sevenGramMessage.replace('12 SR', '12 USD')],
    ['invalid amount', sevenGramMessage.replace('12 SR', '12.345 SR')],
    ['negative amount', sevenGramMessage.replace('12 SR', '-12 SR')],
    ['missing card', sevenGramMessage.replace('2271', '')],
    ['overlong card', sevenGramMessage.replace('2271', '227112345')],
    ['malformed card', sevenGramMessage.replace('2271', '2271abc')],
    ['missing merchant', sevenGramMessage.replace('لـSeven Gram', '')],
    ['empty merchant', sevenGramMessage.replace('Seven Gram', '')],
  ])('retains %s for review', (_name, sms) => {
    expect(parse(sms)).toEqual({ type: 'needs_review', reason: 'malformed_notification' });
  });

  it.each(['', '26/13/13 23:17', '20/1/1 12:00'])(
    'uses the message arrival timestamp when content date is %j',
    (date) => {
      expect(parse(sevenGramMessage.replace('26/11/10 23:17', date))).toMatchObject({
        type: 'transaction',
        transaction: { occurredAt: '2026-11-09T23:17:00.000+03:00' },
      });
    },
  );

  it('keeps the format specific to the selected bank', () => {
    expect(parseSms(sevenGramMessage, sevenGramReceivedAt, banks, 'SAB', parsing)).toEqual({
      type: 'needs_review',
      reason: 'malformed_notification',
    });
  });
});

describe('Al Rajhi compact credit-card payment receipts', () => {
  const message = 'بطاقة فيزا:سداد بـSR 80.50 \\nعبر2393;فيزا\\nرصيد:1200.1 SR \\n؜5/11/26 21:56';
  const receivedAt = '2026-11-05T18:56:40.094Z';
  const parse = (sms: string) => parseSms(sms, receivedAt, banks, 'AlRajhiBank', parsing);

  it.each([
    ['literal newline escapes', message],
    ['newlines', message.replaceAll('\\n', '\n')],
    ['CRLF', message.replaceAll('\\n', '\r\n')],
    ['Arabic digits', message.replace('80.50', '٨٠٫٥٠').replace('2393', '٢٣٩٣')],
    ['no balance', message.replace('رصيد:1200.1 SR', '')],
    ['currency after amount', message.replace('SR 80.50', '80.50 SR')],
  ])('credits the card without inventing a funding account with %s', (_name, sms) => {
    expect(parse(sms!)).toMatchObject({
      type: 'transaction',
      transaction: {
        bank: 'alrajhi',
        kind: 'transfer_in',
        cardPaymentReceived: true,
        accountAlias: '2393',
        amountCents: 8050,
        principalCents: 8050,
        feeCents: 0,
        transferCounterpartyAlias: undefined,
        payee: '',
        occurredAt: '2026-11-05T21:56:40.094+03:00',
      },
    });
  });

  it.each([
    ['missing amount', message.replace('SR 80.50', 'SR')],
    ['foreign amount', message.replace('SR 80.50', 'USD 80.50')],
    ['invalid amount', message.replace('80.50', '80.501')],
    ['missing card', message.replace('2393', '')],
    ['invalid card', message.replace('2393', '239312345')],
  ])('holds a receipt with %s for review', (_name, sms) => {
    expect(parse(sms!)).toStrictEqual({ type: 'needs_review', reason: 'malformed_notification' });
  });

  it('does not mark an ordinary deposit as a credit-card repayment', () => {
    const result = parse('Incoming transfer To: 2393 Amount: SAR 80.50 Balance: SAR 1200.10');
    expect(result).toMatchObject({ type: 'transaction', transaction: { kind: 'transfer_in' } });
    if (result.type === 'transaction')
      expect(result.transaction.cardPaymentReceived).toBeUndefined();
  });
});

describe('reported Arabic refund and local transfer formats', () => {
  const receivedAt = '2026-11-11T20:10:00+03:00';
  const transfer =
    'حوالة محلية صادرة بـSR 100\nمن0131\nلـ1000;Example Recipient\nرسوم:0.29 SR\n26/11/11 20:08';
  const refund =
    'بطاقة ائتمانية استرداد مبلغ\nبطاقة:8077;فيزا\nمبلغ:119 SAR\nالتاجر:Amazon sa\nفي:11/11/26 20:08';
  const parse = (sms: string) => parseSms(sms, receivedAt, banks, 'AlRajhiBank', parsing);

  it.each(['\n', '\\n', '\r\n', ' '])(
    'parses both reported formats with %j separators',
    (separator) => {
      expect(parse(transfer.replaceAll('\n', separator))).toMatchObject({
        type: 'transaction',
        transaction: {
          kind: 'transfer_out',
          accountAlias: '0131',
          transferCounterpartyAlias: '1000',
          principalCents: -10000,
          amountCents: -10029,
          feeCents: 29,
          payee: 'Example Recipient',
          occurredAt: '2026-11-11T20:10:00.000+03:00',
        },
      });
      expect(parse(refund.replaceAll('\n', separator))).toMatchObject({
        type: 'transaction',
        transaction: {
          kind: 'refund',
          accountAlias: '8077',
          amountCents: 11900,
          payee: 'Amazon sa',
        },
      });
    },
  );
  it.each([
    transfer.replace('SR 100', '١٠٠ SR').replace('0131', '٠١٣١'),
    transfer.replace('صادرة بـSR 100', 'صادرةبـ100 SR'),
  ])('parses compact wording and Arabic numerals: %s', (message) => {
    expect(parse(message)).toMatchObject({
      type: 'transaction',
      transaction: { principalCents: -10000, accountAlias: '0131' },
    });
  });
  it.each([
    transfer.replace('SR 100', 'USD 100'),
    transfer.replace('SR 100', 'SR 100.001'),
    transfer.replace('SR 100', 'SR -100'),
    transfer.replace('من0131', ''),
    transfer.replace('لـ1000', ''),
    refund.replace('Amazon sa', ''),
  ])('keeps malformed values in review: %s', (message) => {
    expect(parse(message)).toMatchObject({
      type: 'needs_review',
      reason: 'malformed_notification',
    });
  });
});

describe('Arabic merchant field boundaries', () => {
  it('keeps the amount label out of the Jahez merchant', () => {
    const result = parseSms(
      'شراء عبر نقاط البيع \nبطاقة:8077 ;فيزا\nلدى:MYSR*Jahe\nمبلغ:77.5 SAR\nرصيد:20020.88 SAR\n؜7/11/26 22:09',
      '2026-11-07T19:09:21.169Z',
      banks,
      'AlRajhiBank',
      parsing,
    );
    expect(result).toMatchObject({
      type: 'transaction',
      transaction: {
        payee: 'MYSR*Jahe',
        amountCents: -7750,
        accountAlias: '8077',
      },
    });
  });
});

it.each([
  ['حوالة محلية واردة بـ100 SR\nمن5202\nالى4101', '5202', ''],
  ['حوالة محلية واردة بـ100 SR\nمن5202;Example Employer\nالى4101', '5202', 'Example Employer'],
  ['حوالة محلية واردة بـ100 SR\nالى4101', undefined, ''],
  ['حوالة محلية واردة بـ100 SR\nمن Example Employer\nالى4101', undefined, 'Example Employer'],
])('extracts compact incoming payer evidence from %s', (message, payer, payee) => {
  const result = parseSms(message, '2026-11-29T12:00:00+03:00', banks, 'AlRajhiBank', parsing);
  expect(result).toMatchObject({
    type: 'transaction',
    transaction: { kind: 'transfer_in', accountAlias: '4101', amountCents: 10000, payee },
  });
  if (result.type === 'transaction')
    expect(result.transaction.transferCounterpartyAlias).toBe(payer);
});

it('lets an explicit incoming marker classify an own-account transfer', () => {
  const result = parseSms(
    'حوالة بين حساباتك واردة مبلغ:SR 1 من:7900 الى:0131',
    '2026-11-29T12:00:00+03:00',
    banks,
    'AlRajhiBank',
    parsing,
  );
  expect(result).toMatchObject({
    type: 'transaction',
    transaction: {
      kind: 'transfer_in',
      accountAlias: '0131',
      transferCounterpartyAlias: '7900',
      amountCents: 100,
    },
  });
});

it('keeps a payer-only account suffix out of the incoming receiving account', () => {
  const result = parseSms(
    'Incoming transfer From: Account **5202 Amount: SAR 10.00',
    '2026-11-29T12:00:00+03:00',
    banks,
    'SAB',
    parsing,
  );
  expect(result.type).toBe('transaction');
  if (result.type !== 'transaction') throw new Error('Expected a parsed incoming transfer');
  expect(result.transaction.accountAlias).toBeUndefined();
  expect(result.transaction.transferCounterpartyAlias).toBe('5202');
  expect(result.transaction.payee).toBe('');
});
