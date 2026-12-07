<script module lang="ts">
  import type { MerchantView } from '../../src/merchant-catalog.js';
  export type MerchantEditorSeed = Pick<MerchantView, 'payee' | 'identifiers' | 'category_id'> &
    Partial<Pick<MerchantView, 'id' | 'conflict'>>;
  export interface MerchantSaveResult {
    merchant: MerchantView;
    updated: number;
  }
</script>

<script lang="ts">
  import { untrack } from 'svelte';
  import { api } from './api.js';
  import { modal } from './modal.js';
  import Icon from './Icon.svelte';
  let {
    merchant,
    catalog,
    onsaved,
    onclose,
  }: {
    merchant?: MerchantEditorSeed;
    catalog: any;
    onsaved: (result: MerchantSaveResult) => void | Promise<void>;
    onclose: () => void;
  } = $props();
  let form = $state(
      untrack(() => ({
        id: merchant?.id,
        identifiers: merchant?.identifiers.join('\n') ?? '',
        payee: merchant?.payee ?? '',
        categoryId: merchant?.conflict ? '' : (merchant?.category_id ?? ''),
        existing: Boolean(merchant?.id),
        customName: Boolean(merchant?.payee),
      })),
    ),
    busy = $state(false),
    error = $state('');
  async function save(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    error = '';
    try {
      const result = await api<MerchantSaveResult>(
        '/api/console/merchants',
        {
          id: form.id,
          identifiers: form.identifiers
            .split('\n')
            .map((phrase: string) => phrase.trim())
            .filter(Boolean),
          payee: form.payee,
          categoryId: form.categoryId || null,
        },
        'PUT',
      );
      await onsaved(result);
    } catch (e) {
      error = (e as Error).message;
    } finally {
      busy = false;
    }
  }
</script>

<dialog
  class="modal"
  use:modal={() => !busy}
  {onclose}
  oncancel={(event) => {
    if (busy) event.preventDefault();
  }}
  aria-label="Edit merchant"
>
  <div class="drawer-heading">
    <h2>{form.existing ? 'Edit merchant' : 'Remember a merchant'}</h2>
    <button class="icon-button" aria-label="Close merchant editor" disabled={busy} onclick={onclose}
      ><Icon name="close" /></button
    >
  </div>
  <form class="panel-body" onsubmit={save}>
    {#if error}<div class="error" role="alert">{error}</div>{/if}
    <label
      >Identifying phrases<textarea
        bind:value={form.identifiers}
        rows="4"
        required
        oninput={(event) => {
          if (!form.customName) form.payee = event.currentTarget.value.split('\n')[0] ?? '';
        }}></textarea><small
        >One phrase per line. A phrase matches anywhere in the parsed merchant name, ignoring case
        and punctuation. The longest saved phrase wins when phrases overlap. Each phrase belongs to
        one merchant.</small
      ></label
    ><label
      >Preferred name / payee<input
        bind:value={form.payee}
        oninput={() => (form.customName = true)}
        maxlength="100"
        required
      /></label
    >
    <div class="form-grid">
      <label
        >Category<select bind:value={form.categoryId}
          ><option value="">Uncategorized / use AI</option
          >{#each catalog.categories.filter((category: any) => !category.isIncome) as category (category.id)}<option
              value={category.id}>{category.name}</option
            >{/each}</select
        ></label
      >
    </div>
    <div class="form-actions">
      <button type="button" disabled={busy} onclick={onclose}>Cancel</button><button
        class="primary"
        disabled={busy}>{busy ? 'Saving…' : 'Save merchant'}<Icon name="check" size={16} /></button
      >
    </div>
  </form>
</dialog>
