<script lang="ts">
  import { untrack } from 'svelte';
  import { api, actions } from './api.js';
  import AnnotationHelp from './AnnotationHelp.svelte';
  import {
    patternFromSelections,
    selectionFieldError,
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
    assignmentError = $state(''),
    busy = $state(false),
    error = $state('');
  const templateActions = [...actions, ['ignored', 'Ignore']] as const;
  const displayedMessage = $derived((event.input.message as string).replace(/\r\n?/g, '\n'));
  const editableFields = selectionFields.filter((key) => key !== 'date');
  const labels: Record<SelectionField, string> = {
    amount: 'Amount',
    merchant: 'Merchant identifier',
    suffix: 'Account / card suffix',
    balance: 'Balance',
    fee: 'Fee',
    to: 'Counterparty suffix',
    date: 'Changing message text',
    variable: 'Changing text',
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
    if (document.activeElement !== input && e.type !== 'blur') return;
    if (e.type === 'blur' && input.selectionEnd === input.selectionStart) return;
    // Textareas expose LF offsets even when the received SMS contains CRLF.
    const raw = event.input.message as string;
    const rawOffset = (offset: number) => {
      let index = 0;
      for (let position = 0; position < offset; position++) {
        index += raw.slice(index, index + 2) === '\r\n' ? 2 : 1;
      }
      return index;
    };
    const start = rawOffset(input.selectionStart),
      end = rawOffset(input.selectionEnd);
    selectedText =
      end > start
        ? {
            value: raw.slice(start, end),
            start,
          }
        : null;
    assignmentError = '';
  }
  function useSelection() {
    if (!selectedText || !field) return;
    assignmentError = selectionFieldError(event.input.message, field, selectedText) ?? '';
    if (!assignmentError) values[field] = { ...selectedText };
  }
  function update(key: SelectionField, value: string) {
    if (value) values[key] = { value };
    else delete values[key];
    assignmentError = '';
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
      value={displayedMessage}
      onselect={capture}
      onselectionchange={capture}
      onpointerup={capture}
      onkeyup={capture}
      onblur={capture}
      dir="auto"></textarea></label
  >
  {#if kind !== 'ignored'}<div class="field-inserter">
      <label
        >Assign selected text to<select bind:value={field} onchange={() => (assignmentError = '')}
          ><option value="" disabled>Choose a field</option
          >{#each editableFields as key (key)}<option value={key}>{labels[key]}</option
            >{/each}</select
        ></label
      >
      <button
        type="button"
        disabled={!selectedText || !field}
        aria-describedby={assignmentError ? 'learn-selection-error' : undefined}
        onclick={useSelection}>Use selected text</button
      >
    </div>
    {#if assignmentError}<div class="error" role="alert" id="learn-selection-error">
        {assignmentError}
      </div>{/if}
    {#if selectedText}<p class="selection-preview muted small" aria-live="polite">
        Selected text <bdi>{selectedText.value}</bdi>
      </p>{/if}
    <AnnotationHelp />{/if}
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
            ? selectionFieldError(event.input.message, key, values[key]!)
            : undefined}
          <label
            ><span id={'learn-label-' + key}
              >{labels[key]}{key !== 'amount' &&
              !(key === 'merchant' && ['purchase', 'refund'].includes(kind))
                ? ' (optional)'
                : ''}</span
            >
            <input
              id={'learn-field-' + key}
              value={values[key]?.value ?? ''}
              aria-labelledby={'learn-label-' + key}
              aria-invalid={Boolean(invalid)}
              aria-describedby={invalid ? 'learn-error-' + key : undefined}
              required={key === 'amount' ||
                (key === 'merchant' && ['purchase', 'refund'].includes(kind))}
              oninput={(e) => update(key, e.currentTarget.value)}
            />
            {#if key === 'variable'}<small
                >Use for changing text such as invoice numbers. This text is ignored during import.</small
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

<style>
  .field-inserter {
    align-items: flex-end;
    flex-wrap: wrap;
  }
  .field-inserter label {
    flex: 1 1 190px;
    margin-bottom: 0;
  }
  .field-inserter select {
    width: 100%;
    min-width: 0;
  }
  .field-inserter button {
    flex: 0 0 auto;
  }
  .selection-preview {
    overflow-wrap: anywhere;
  }
  .selection-preview bdi {
    color: var(--ink);
  }
</style>
