import { describe, expect, it } from 'vitest';
import { patternFromSelections, selectionError } from '../src/template-selection.js';
import { compileMessageTemplate, templateSchema } from '../src/console-config.js';

describe('learning literal SMS fields', () => {
  it('preserves Arabic text and punctuation while capturing future values', () => {
    const pattern = patternFromSelections('عملية: متجر! مبلغ ١٢٫٥٠ ريال بطاقة ١٢٣٤', {
      merchant: { value: 'متجر!' },
      amount: { value: '١٢٫٥٠' },
      suffix: { value: '١٢٣٤' },
    });
    expect(pattern).toBe('عملية: {merchant} مبلغ {amount} ريال بطاقة {suffix}');
    expect(
      compileMessageTemplate(pattern).exec('عملية: آخر مبلغ ٩٩٫٩٠ ريال بطاقة ٥٦٧٨')?.groups,
    ).toMatchObject({ merchant: 'آخر', amount: '٩٩٫٩٠', suffix: '٥٦٧٨' });
  });
  it('requires exact text and explicit positions for repeated values', () => {
    expect(selectionError('Amount 25 balance 25', { value: 'Coffee' })).toMatch(/actual part/);
    expect(selectionError('Amount 25 balance 25', { value: '25' })).toMatch(/more than once/);
    expect(selectionError('Amount 25 balance 25', { value: '25', start: 7 })).toBeUndefined();
    expect(() =>
      patternFromSelections('Amount 25 balance 25', {
        amount: { value: '25', start: 7 },
        balance: { value: '25', start: 18 },
      }),
    ).not.toThrow();
  });
  it('rejects overlapping selections, forged offsets, partial numbers and adjacent fields', () => {
    expect(() =>
      patternFromSelections('Paid 125.00 at Shop', { amount: { value: '25.00' } }),
    ).toThrow(/complete number/);
    expect(() =>
      patternFromSelections('Paid 25 at Shop', { amount: { value: '25', start: 0 } }),
    ).toThrow(/actual part/);
    expect(() =>
      patternFromSelections('Paid 25 at Shop', {
        amount: { value: '25' },
        merchant: { value: '25 at Shop' },
      }),
    ).toThrow(/overlap/);
    expect(() =>
      compileMessageTemplate(
        patternFromSelections('25Shop', { amount: { value: '25' }, merchant: { value: 'Shop' } }),
      ),
    ).toThrow(/Separate fields/);
  });
  it('rejects missing amounts and placeholder injection in the sample', () => {
    expect(() => patternFromSelections('Shop', { merchant: { value: 'Shop' } })).toThrow(/amount/);
    expect(() => patternFromSelections('25 {merchant}', { amount: { value: '25' } })).toThrow(
      /braces/,
    );
  });
});

describe('message arrival dates in literal SMS templates', () => {
  it.each([
    ['٥/١١/٢٦ ١٤:٣٠', 'd/M/yy H:mm'],
    ['26/11/5 14:30', 'yy/M/d H:mm'],
    ['2026-11-05T14:30:00+03:00', 'iso'],
    ['31/2/26', 'd/M/yy'],
  ] as const)('retains arrival time when the content contains %s', async (date, dateFormat) => {
    const { matchMessageTemplate } = await import('../src/console-config.js');
    const tx = matchMessageTemplate(
      templateSchema.parse({
        id: 'date-test',
        name: 'Receipt',
        bank: 'sab',
        kind: 'purchase',
        pattern: 'Paid {amount} at {date}',
        dateFormat,
        enabled: true,
      }),
      `Paid 25 at ${date}`,
      '2026-11-05T12:00:12.345Z',
      'sab',
    );
    expect(tx?.occurredAt).toBe('2026-11-05T15:00:12.345+03:00');
  });
  it('discards obsolete date format settings when an existing template is saved', () => {
    const template = templateSchema.parse({
      id: 'legacy-date',
      name: 'Receipt',
      bank: 'sab',
      kind: 'purchase',
      pattern: 'Paid {amount} at {date}',
      dateFormat: 'd/M/yy H:mm',
    });
    expect(template).not.toHaveProperty('dateFormat');
  });
});

describe('invoice numbers and SAR labels in literal SMS templates', () => {
  it('teaches complete invoice and currency selections as changing values', () => {
    const pattern = patternFromSelections('Paid SR 25 invoice 000123\n7/12/26 08:33', {
      amount: { value: '25' },
      invoice: { value: '000123' },
      sar: { value: 'SR' },
      date: { value: '7/12/26 08:33' },
    });
    expect(pattern).toBe('Paid {sar} {amount} invoice {invoice}\n{date}');
    const groups = compileMessageTemplate(pattern).exec(
      'Paid sar 99 invoice ٠٠٠٤٥٦\n8/12/26 09:00',
    )?.groups;
    expect(groups).toMatchObject({ amount: '99', date: '8/12/26 09:00' });
    expect(groups).not.toHaveProperty('invoice');
    expect(groups).not.toHaveProperty('sar');
    expect(compileMessageTemplate('Paid {amount} {sar}').test('Paid 25 SAR')).toBe(true);
    expect(compileMessageTemplate('Paid {sar}{amount}').test('Paid SAR25')).toBe(true);
    expect(compileMessageTemplate('Paid {amount}{sar}').test('Paid 25SR')).toBe(true);
    expect(
      patternFromSelections('Paid SAR25', { amount: { value: '25' }, sar: { value: 'SAR' } }),
    ).toBe('Paid {sar}{amount}');
    expect(compileMessageTemplate(pattern).test('Paid SAR 25 invoice 123 456')).toBe(false);
  });

  it.each(['ABC', '123.45', '1e10', '1'.repeat(65)])(
    'rejects an invalid selected invoice number %s',
    (invoice) => {
      expect(() =>
        patternFromSelections(`Paid 25 invoice ${invoice}`, {
          amount: { value: '25' },
          invoice: { value: invoice },
        }),
      ).toThrow(/invoice/);
    },
  );

  it('rejects partial invoice numbers and currency labels', () => {
    expect(() =>
      patternFromSelections('Paid 25 invoice 000123', {
        amount: { value: '25' },
        invoice: { value: '123' },
      }),
    ).toThrow(/complete number/);
    expect(() =>
      patternFromSelections('Paid XSR 25', {
        amount: { value: '25' },
        sar: { value: 'SR' },
      }),
    ).toThrow(/complete currency/);
    expect(() =>
      patternFromSelections('Paid USD 25', {
        amount: { value: '25' },
        sar: { value: 'USD' },
      }),
    ).toThrow(/SR or SAR/);
  });

  it.each([
    'Paid {amount} {merchant}',
    'Paid {amount} invoice {invoice} {date}',
    'Paid {amount} merchant {merchant}\n{date}',
    'Paid {amount} invoice {invoice} repeat {invoice}',
  ])('keeps ambiguous or repeated fields invalid in %s', (pattern) => {
    expect(() => compileMessageTemplate(pattern)).toThrow();
  });

  it('retains exact invoice and currency matches in existing literal templates', () => {
    const expression = compileMessageTemplate('Paid SR {amount} invoice 000123');
    expect(expression.test('Paid SR 25 invoice 000123')).toBe(true);
    expect(expression.test('Paid SAR 25 invoice 000123')).toBe(false);
    expect(expression.test('Paid SR 25 invoice 000456')).toBe(false);
  });
});
