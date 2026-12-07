<script lang="ts">
  import { modal } from './modal.js';
  import { onMount } from 'svelte';
  import { api, when } from './api.js';
  import Icon from './Icon.svelte';
  import MerchantEditor, { type MerchantSaveResult } from './MerchantEditor.svelte';
  import type { MerchantView } from '../../src/merchant-catalog.js';
  let { catalog, notify }: { catalog: any; notify: (message: string) => void } = $props();
  let merchants = $state<MerchantView[]>([]),
    search = $state(''),
    form = $state<{ merchant?: MerchantView } | null>(null),
    deleting = $state<MerchantView | null>(null),
    busy = $state(false),
    error = $state('');
  const filtered = $derived(
    merchants.filter((m) =>
      (m.payee + ' ' + m.identifiers.join(' ')).toLowerCase().includes(search.toLowerCase()),
    ),
  );
  async function load() {
    try {
      merchants = (await api<{ merchants: MerchantView[] }>('/api/console/merchants')).merchants;
    } catch (e) {
      error = (e as Error).message;
    }
  }
  async function saved(result: MerchantSaveResult) {
    form = null;
    notify(
      `Merchant saved. ${result.updated ? result.updated + ' SMS payees updated in Actual. ' : ''}Future messages will use this name.`,
    );
    await load();
  }
  async function recheck() {
    busy = true;
    try {
      const result = await api('/api/console/merchants/recheck', {}, 'POST');
      await load();
      notify(
        `Checked ${result.checked} Al Rajhi messages: ${result.repaired} merchant keys repaired, ${result.needsReview} need review, ${result.unavailable} lack original messages.`,
      );
    } catch (e) {
      notify((e as Error).message);
    } finally {
      busy = false;
    }
  }
  async function remove() {
    busy = true;
    try {
      await api('/api/console/merchants/' + encodeURIComponent(deleting!.id), undefined, 'DELETE');
      deleting = null;
      notify('Merchant removed from sms2actual.');
      await load();
    } catch (e) {
      notify((e as Error).message);
    } finally {
      busy = false;
    }
  }
  function edit(merchant?: MerchantView) {
    form = { merchant };
  }
  onMount(() => {
    void load();
  });
</script>

<div class="page-heading merchants-heading">
  <div>
    <span class="eyebrow">FAMILIAR NAMES, FEWER DECISIONS</span>
    <h1>Your merchants<span class="green">.</span></h1>
    <p>Every remembered merchant is one less thing to categorize.</p>
  </div>
  <div class="button-row">
    <button
      disabled={busy}
      onclick={recheck}
      aria-label={busy ? 'Rechecking…' : 'Recheck Al Rajhi merchants'}
      ><span class="desktop-recheck">{busy ? 'Rechecking…' : 'Recheck Al Rajhi merchants'}</span
      ><span class="phone-recheck">{busy ? 'Rechecking…' : 'Recheck'}</span></button
    >
    <button class="primary" onclick={() => edit()}
      ><Icon name="plus" size={17} />Add merchant</button
    >
  </div>
</div>
{#snippet matchingGuidance()}
  Merchants are shared across all accounts and cards. An identifying phrase matches wherever it
  appears in the parsed merchant name. Saving the same preferred name combines merchants and their
  phrases.
{/snippet}
<div class="info-box subtle merchants-info">
  <Icon name="ai" size={20} /><span>{@render matchingGuidance()}</span>
</div>
<details class="phone-guidance">
  <summary>How merchant matching works</summary>
  <p>{@render matchingGuidance()}</p>
</details>
{#if error}<div class="error" role="alert">{error}</div>{/if}
<section class="panel merchants-panel">
  <div class="table-toolbar">
    <div class="search-field">
      <Icon name="search" size={18} /><input
        bind:value={search}
        aria-label="Search merchants"
        placeholder="Find a merchant…"
      />
    </div>
    <span class="muted small">{filtered.length} merchants</span>
  </div>
  <div class="table-scroll">
    <table class="merchants-table">
      <thead
        ><tr
          ><th>Preferred name</th><th>Identifying phrases</th><th>Category</th><th>Learned from</th
          ><th>Last updated</th><th></th></tr
        ></thead
      ><tbody
        >{#each filtered as m (m.id)}<tr class="merchant-row"
            ><td class="merchant-name"
              ><div class="payee-cell">
                <span class="merchant-avatar">{m.payee.slice(0, 1).toUpperCase()}</span>
                <div>
                  <strong>{m.payee}</strong>{#if m.reviewReason}<small>{m.reviewReason}</small>{/if}
                </div>
              </div></td
            ><td class="merchant-phrases" dir="auto"
              >{#each m.identifiers as identifier (identifier)}<div>{identifier}</div>{/each}</td
            ><td class="merchant-category"
              ><span class="tag"
                >{catalog.categories.find((c: any) => c.id === m.category_id)?.name ??
                  'Uncategorized'}</span
              ></td
            ><td class="merchant-source"
              ><span
                >{m.source === 'local'
                  ? 'Your edit'
                  : m.source === 'actual'
                    ? 'Actual history'
                    : m.source === 'ai'
                      ? 'AI suggestion'
                      : 'SMS'}</span
              ><time class="phone-updated muted" datetime={m.updated_at}>{when(m.updated_at)}</time
              ></td
            ><td class="merchant-updated muted">{when(m.updated_at)}</td><td
              class="merchant-actions"
              ><div class="button-row">
                <button disabled={busy} onclick={() => edit(m)}
                  >{m.reviewReason ? 'Review' : 'Edit'}</button
                >
                <button
                  class="text-button danger"
                  disabled={busy}
                  onclick={() => (deleting = m)}
                  aria-label={'Delete ' + m.payee}>Delete</button
                >
              </div></td
            ></tr
          >{/each}</tbody
      >
    </table>
  </div>
  {#if !filtered.length}<div class="empty">
      <Icon name="merchants" size={34} />
      <h3>{search ? 'No matching merchants.' : 'Good habits start with one merchant.'}</h3>
      <p>
        {search
          ? 'Try searching by another name.'
          : 'Mappings appear here as categorized history is learned from Actual. You can add your own.'}
      </p>
    </div>{/if}
</section>
{#if deleting}<dialog
    class="modal"
    use:modal
    onclose={() => (deleting = null)}
    aria-label="Delete merchant"
  >
    <div class="drawer-heading">
      <h2>Delete merchant</h2>
      <button
        class="icon-button"
        aria-label="Close"
        disabled={busy}
        onclick={() => (deleting = null)}><Icon name="close" /></button
      >
    </div>
    <div class="panel-body">
      <p class="merchant-delete-message">
        Remove <bdi dir="auto">{deleting.payee}</bdi> and its saved identifiers from sms2actual?
      </p>
      <p>
        Actual keeps the payee and its transactions. History refreshes will keep this merchant
        removed. You can add its identifiers again to restore it.
      </p>
      <div class="form-actions">
        <button disabled={busy} onclick={() => (deleting = null)}>Cancel</button>
        <button class="danger" disabled={busy} onclick={remove}
          >{busy ? 'Deleting…' : 'Delete merchant'}</button
        >
      </div>
    </div>
  </dialog>{/if}
{#if form}<MerchantEditor
    merchant={form.merchant}
    {catalog}
    onsaved={saved}
    onclose={() => (form = null)}
  />{/if}

<style>
  .merchant-delete-message {
    overflow-wrap: anywhere;
  }
  .phone-updated,
  .phone-recheck,
  .phone-guidance {
    display: none;
  }

  @media (max-width: 720px) {
    .merchants-heading {
      gap: 10px;
      margin-bottom: 8px;
    }
    .merchants-heading .eyebrow,
    .merchants-heading p {
      display: none;
    }
    .merchants-heading .button-row {
      flex-basis: 100%;
      gap: 8px;
    }
    .merchants-heading button {
      min-height: 34px;
      padding: 7px 9px;
      font-size: 11px;
    }
    .merchants-info,
    .desktop-recheck {
      display: none;
    }
    .phone-recheck {
      display: inline;
    }
    .phone-guidance {
      display: block;
      margin: 0 0 8px;
      padding-top: 0;
      border-top: 0;
      color: var(--muted);
      font-size: 11px;
    }
    .phone-guidance summary {
      padding-block: 4px;
      font-size: 11px;
    }
    .phone-guidance[open] > summary {
      margin-bottom: 5px;
    }
    .phone-guidance p {
      line-height: 1.6;
    }
    .merchants-panel .table-toolbar {
      padding: 10px 12px;
      gap: 8px;
    }
    .merchants-panel .search-field {
      flex: 1;
      min-width: 0;
    }
    .merchants-panel .search-field input {
      min-width: 0;
      width: 100%;
    }
    .merchants-panel .table-toolbar > span {
      flex-shrink: 0;
      font-size: 10px;
    }
    .merchants-panel .table-scroll {
      overflow: visible;
    }
    .merchants-table,
    .merchants-table tbody {
      display: block;
      width: 100%;
      min-width: 0;
    }
    .merchants-table thead {
      display: none;
    }
    .merchant-row {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      grid-template-areas:
        'name actions'
        'category actions'
        'phrases phrases'
        'source source';
      align-items: start;
      gap: 5px 10px;
      padding: 11px 12px;
    }
    .merchant-row + .merchant-row {
      border-top: 1px solid var(--line);
    }
    .merchant-row td {
      display: block;
      min-width: 0;
      border: 0;
      padding: 0;
      overflow-wrap: anywhere;
    }
    .merchant-name {
      grid-area: name;
    }
    .merchant-name .payee-cell {
      gap: 7px;
      min-width: 0;
      align-items: flex-start;
    }
    .merchant-name .payee-cell > div {
      min-width: 0;
    }
    .merchant-name .merchant-avatar {
      width: 25px;
      height: 25px;
      border-radius: 6px;
      font-size: 11px;
    }
    .merchant-name strong {
      display: block;
      font-size: 12px;
    }
    .merchant-name small {
      font-size: 10px;
    }
    .merchant-category {
      grid-area: category;
    }
    .merchant-category .tag {
      max-width: 100%;
      white-space: normal;
      font-size: 10px;
    }
    .merchant-phrases {
      grid-area: phrases;
      font-size: 11px;
      color: var(--muted);
    }
    .merchant-row .merchant-source {
      display: flex;
      grid-area: source;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 3px 10px;
      color: var(--muted);
      font-size: 10px;
    }
    .phone-updated {
      display: inline;
    }
    .merchant-row .merchant-updated {
      display: none;
    }
    .merchant-actions {
      grid-area: actions;
    }
    .merchant-actions .button-row {
      flex-direction: column;
      align-items: stretch;
      gap: 3px;
    }
    .merchant-actions button {
      min-height: 30px;
      padding: 5px 8px;
      font-size: 11px;
    }
  }
</style>
