/** Literal selections keep learned formats anchored to the received SMS. */
export const selectionFields = [
  'amount',
  'merchant',
  'suffix',
  'balance',
  'fee',
  'to',
  'date',
  'variable',
  'sar',
] as const;
export type SelectionField = (typeof selectionFields)[number];
export const annotationDescriptions: Record<
  SelectionField,
  { label: string; description: string }
> = {
  amount: {
    label: 'Amount',
    description: 'Required positive transaction amount, without currency.',
  },
  merchant: { label: 'Merchant identifier', description: 'Merchant or payee text in the message.' },
  suffix: {
    label: 'Account / card suffix',
    description: 'Three to six digits used to route the account.',
  },
  balance: { label: 'Balance', description: 'Account balance after the transaction.' },
  fee: { label: 'Fee', description: 'Separate fee on a transfer or card payment.' },
  to: {
    label: 'Counterparty suffix',
    description: 'Three to six digits identifying the other account.',
  },
  date: {
    label: 'Message date',
    description: 'Changing date text. Transactions use the SMS arrival time.',
  },
  variable: {
    label: 'Changing text',
    description:
      'One to 300 characters on one line, ignored during import. May repeat in a pattern.',
  },
  sar: { label: 'SAR currency', description: 'Matches either SR or SAR.' },
};

export function normalizeTemplateAnnotations(pattern: string): string {
  return pattern.replaceAll('{invoice}', '{variable}');
}
export interface TextSelection {
  value: string;
  start?: number;
}
export type TemplateSelections = Partial<Record<SelectionField, TextSelection>>;
const moneySelection = /^[\d٠-٩][\d٠-٩,.٬٫]{0,31}$/u;
const selectionPatterns: Record<SelectionField, RegExp> = {
  amount: moneySelection,
  merchant: /^[^\r\n]{1,300}$/u,
  suffix: /^[\d٠-٩]{3,6}$/u,
  balance: moneySelection,
  fee: moneySelection,
  to: /^[\d٠-٩]{3,6}$/u,
  date: /^[^\r\n]{1,80}$/u,
  variable: /^[^\r\n]{1,300}$/u,
  sar: /^(?:SAR|SR)$/iu,
};

export function selectionError(message: string, selection: TextSelection): string | undefined {
  const { value, start } = selection;
  if (!value || !message.includes(value)) return 'Select an actual part of the received SMS text.';
  if (start !== undefined) {
    if (
      !Number.isInteger(start) ||
      start < 0 ||
      message.slice(start, start + value.length) !== value
    )
      return 'Select an actual part of the received SMS text.';
  } else if (message.indexOf(value) !== message.lastIndexOf(value))
    return 'This text occurs more than once. Select the intended occurrence in the SMS.';
}

export function selectionFieldError(
  message: string,
  field: SelectionField,
  selection: TextSelection,
): string | undefined {
  const error = selectionError(message, selection);
  if (error) return error;
  if (!selectionPatterns[field].test(selection.value))
    return field === 'sar'
      ? 'Select SR or SAR from the SMS.'
      : `Select a valid ${annotationDescriptions[field].label.toLocaleLowerCase()} from the SMS.`;
  const start = selection.start ?? message.indexOf(selection.value);
  const before = message[start - 1] ?? '',
    after = message[start + selection.value.length] ?? '';
  if (
    ['amount', 'balance', 'fee', 'suffix', 'to'].includes(field) &&
    /[\d٠-٩.,٬٫]/u.test(before + after)
  )
    return 'Select the complete number from the SMS.';
  if (field === 'sar' && /\p{L}/u.test(before + after))
    return 'Select the complete currency label from the SMS.';
}

export function patternFromSelections(message: string, selections: TemplateSelections): string {
  if (!selections.amount?.value) throw new Error('Select the amount from the SMS.');
  // Literal braces would be interpreted as placeholders by the template compiler.
  if (/[{}]/u.test(message)) throw new Error('Messages containing braces need a manual template.');
  const spans = selectionFields
    .flatMap((field) => {
      const selection = selections[field];
      if (!selection?.value) return [];
      const error = selectionFieldError(message, field, selection);
      if (error) throw new Error(`${field}: ${error}`);
      return [
        {
          field,
          start: selection.start ?? message.indexOf(selection.value),
          value: selection.value,
        },
      ];
    })
    .sort((a, b) => a.start - b.start);
  let pattern = '',
    end = 0;
  for (const span of spans) {
    if (span.start < end) throw new Error('Selected fields must not overlap.');
    pattern += message.slice(end, span.start) + `{${span.field}}`;
    end = span.start + span.value.length;
  }
  return (pattern + message.slice(end)).trim();
}
