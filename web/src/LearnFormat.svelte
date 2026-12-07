<script lang="ts">
  import { untrack } from 'svelte';
  import { api, actions } from './api.js';
  import {
    patternFromSelections,
    selectionError,
    selectionFields,
    type TemplateSelections,
    type SelectionField,
  } from '../../src/template-selection.js';
  let {
    event,
    catalog,
    onlearned,
  }: { event: any; catalog: any; onlearned: (ignored: boolean) => void } = $props();
  let name = $state(''),
    kind = $state(untrack(() => event.reviewDraft?.kind ?? '')),
    categoryId = $state(''),
    flaggedText = $state(''),
    values = $state<TemplateSelections>(
      untrack(() => JSON.parse(JSON.stringify(event.reviewSelections ?? {}))),
    ),
    field = $state<SelectionField | ''>(''),
    selectedText = $state<{ value: string; start: number } | null>(null),
    busy = $state(false),
    error = $state('');
  const templateActions = [...actions, ['ignored', 'Ignore']] as const;
  const editableFields = selectionFields.filter((key) => key !== 'date');
  const labels: Record<SelectionField, string> = {
    amount: 'Amount',
    merchant: 'Merchant identifier',
    suffix: 'Account / card suffix',
    balance: 'Balance',
    fee: 'Fee',
    to: 'Counterparty suffix',
    date: 'Changing message text',
    invoice: 'Changing invoice number',
    sar: 'SAR currency (SR or SAR)',
  };
  const draft = $derived.by(() => {
    if (kind === 'ignored') return { pattern: '', error: '' };
    try {
      return { pattern: patternFromSelections(event.input.message, values), error: '' };
    } catch (e) {
      return { pattern: '', error: (e as Error).message };
    }
  });
  const pattern = $derived(draft.pattern);
  function capture(e: Event) {
    const input = e.currentTarget as HTMLTextAreaElement;
    selectedText =
      input.selectionEnd > input.selectionStart
        ? {
            value: input.value.slice(input.selectionStart, input.selectionEnd),
            start: input.selectionStart,
          }
        : null;
  }
  function useSelection() {
    if (selectedText && field) values[field] = { ...selectedText };
    error = '';
  }
  function update(key: SelectionField, value: string) {
    if (value) values[key] = { value };
    else delete values[key];
    error = '';
  }
  async function save(e: SubmitEvent) {
    e.preventDefault();
    busy = true;
    error = '';
    try {
      await api('/api/console/events/' + encodeURIComponent(event.id) + '/learn', {
        name,
        kind,
        categoryId: categoryId || undefined,
        flaggedStrings: flaggedText
          .split('\n')
          .map((phrase) => phrase.trim())
          .filter(Boolean),
        selections: kind === 'ignored' ? {} : values,
      });
      onlearned(kind === 'ignored');
    } catch (e) {
      error = (e as Error).message;
    } finally {
      busy = false;
    }
  }
</script>

<section class="learn-format">
  <h3>Teach this format</h3>
  {#if Object.keys(values).length}<p class="muted small">
      Recognized values are filled in below. Check the selections and mark any other values that
      change.
    </p>{/if}
  <p class="muted small">
    Select the values in the received SMS, or copy them exactly into the boxes below. Keep labels
    outside the selection and select the amount without its currency.
  </p>
  <label
    >Received SMS — select a value<textarea
      rows="6"
      readonly
      value={event.input.message}
      onselect={capture}
      dir="auto"></textarea></label
  >
  {#if kind !== 'ignored'}<div class="field-inserter">
      <label
        >Assign selected text to<select bind:value={field}
          ><option value="" disabled>Choose a field</option
          >{#each editableFields as key (key)}<option value={key}>{labels[key]}</option
            >{/each}</select
        ></label
      >
      <button type="button" disabled={!selectedText || !field} onclick={useSelection}
        >Use selected text</button
      >
    </div>{/if}
  <form onsubmit={save}>
    <div class="form-grid">
      <label
        >Format name<input
          bind:value={name}
          maxlength="100"
          required
          placeholder="e.g. Card purchases"
        /></label
      >
      <label
        >Format action<select bind:value={kind} required
          ><option value="" disabled>Select action</option
          >{#each templateActions as [value, label] (value)}<option {value}>{label}</option
            >{/each}</select
        ></label
      >
      <label class="full"
        >Flagged phrases<textarea
          rows="3"
          bind:value={flaggedText}
          required={kind === 'ignored'}
          placeholder="One phrase per line"></textarea><small
          >Any phrase selects this message class before its fields are extracted.</small
        ></label
      >
      {#if kind !== 'ignored'}{#each editableFields as key (key)}
          {@const invalid = values[key]
            ? selectionError(event.input.message, values[key]!)
            : undefined}
          <label
            >{labels[key]}{key !== 'amount' &&
            !(key === 'merchant' && ['purchase', 'refund'].includes(kind))
              ? ' (optional)'
              : ''}
            <input
              value={values[key]?.value ?? ''}
              aria-invalid={Boolean(invalid)}
              aria-describedby={invalid ? 'learn-error-' + key : undefined}
              required={key === 'amount' ||
                (key === 'merchant' && ['purchase', 'refund'].includes(kind))}
              oninput={(e) => update(key, e.currentTarget.value)}
            />
            {#if key === 'invoice'}<small
                >Invoice numbers may vary between matches and are ignored during import.</small
              >{:else if key === 'sar'}<small
                >Select SR or SAR so either spelling matches future messages.</small
              >{/if}
            {#if invalid}<small id={'learn-error-' + key} class="error-text">{invalid}</small>{/if}
          </label>
        {/each}
        <label class="full"
          >Format category<select bind:value={categoryId}
            ><option value="">Use merchant mapping / AI</option
            >{#each catalog.categories as category (category.id)}<option value={category.id}
                >{category.name}</option
              >{/each}</select
          ></label
        >{/if}
    </div>
    {#if kind !== 'ignored'}<p class="muted small">
        Transactions use the SMS arrival date and time. Recognized dates inside the message are
        handled automatically when matching future messages. Select the positive SAR amount and
        other changing values, including the balance, fees, and account suffix when present.
      </p>{/if}
    {#if draft.error && values.amount?.value}<div class="error" role="alert">
        {draft.error}
      </div>{/if}
    {#if error}<div class="error" role="alert">{error}</div>{/if}
    <div class="form-actions">
      <button
        class="primary"
        disabled={busy ||
          (kind !== 'ignored' && !pattern) ||
          (kind === 'ignored' && !flaggedText.trim()) ||
          !kind ||
          !name}
        >{busy
          ? 'Validating…'
          : kind === 'ignored'
            ? 'Learn ignore rule'
            : 'Learn format & import'}</button
      >
    </div>
  </form>
</section>
