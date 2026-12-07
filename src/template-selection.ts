/** Literal selections keep learned formats anchored to the received SMS. */
export const selectionFields = [
  'amount',
  'merchant',
  'suffix',
  'balance',
  'fee',
  'to',
  'date',
  'invoice',
  'sar',
] as const;
export type SelectionField = (typeof selectionFields)[number];
export interface TextSelection {
  value: string;
  start?: number;
}
export type TemplateSelections = Partial<Record<SelectionField, TextSelection>>;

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

export function patternFromSelections(message: string, selections: TemplateSelections): string {
  if (!selections.amount?.value) throw new Error('Select the amount from the SMS.');
  // Literal braces would be interpreted as placeholders by the template compiler.
  if (/[{}]/u.test(message)) throw new Error('Messages containing braces need a manual template.');
  const spans = selectionFields
    .flatMap((field) => {
      const selection = selections[field];
      if (!selection?.value) return [];
      const error = selectionError(message, selection);
      if (error) throw new Error(`${field}: ${error}`);
      if (field === 'invoice' && !/^[\d٠-٩]{1,64}$/u.test(selection.value))
        throw new Error('invoice: Select the complete invoice number, up to 64 digits.');
      if (field === 'sar' && !/^(?:SAR|SR)$/iu.test(selection.value))
        throw new Error('sar: Select SR or SAR from the SMS.');
      const start = selection.start ?? message.indexOf(selection.value);
      if (['amount', 'balance', 'fee', 'suffix', 'to', 'invoice'].includes(field)) {
        const before = message[start - 1] ?? '',
          after = message[start + selection.value.length] ?? '';
        if (/[\d٠-٩.,٬٫]/u.test(before) || /[\d٠-٩.,٬٫]/u.test(after))
          throw new Error(`${field}: Select the complete number from the SMS.`);
      }
      if (
        field === 'sar' &&
        /\p{L}/u.test((message[start - 1] ?? '') + (message[start + selection.value.length] ?? ''))
      )
        throw new Error('sar: Select the complete currency label from the SMS.');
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
