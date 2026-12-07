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

<div class="page-heading">
  <div>
    <span class="eyebrow">FAMILIAR NAMES, FEWER DECISIONS</span>
    <h1>Your merchants<span class="green">.</span></h1>
    <p>Every remembered merchant is one less thing to categorize.</p>
  </div>
  <div class="button-row">
    <button disabled={busy} onclick={recheck}
      >{busy ? 'Rechecking…' : 'Recheck Al Rajhi merchants'}</button
    >
    <button class="primary" onclick={() => edit()}
      ><Icon name="plus" size={17} />Add merchant</button
    >
  </div>
</div>
<div class="info-box subtle">
  <Icon name="ai" size={20} /><span
    >Merchants are shared across all accounts and cards. An identifying phrase matches wherever it
    appears in the parsed merchant name. Saving the same preferred name combines merchants and their
    phrases.</span
  >
</div>
{#if error}<div class="error" role="alert">{error}</div>{/if}
<section class="panel">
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
    <table>
      <thead
        ><tr
          ><th>Preferred name</th><th>Identifying phrases</th><th>Category</th><th>Learned from</th
          ><th>Last updated</th><th></th></tr
        ></thead
      ><tbody
        >{#each filtered as m (m.id)}<tr
            ><td
              ><div class="payee-cell">
                <span class="merchant-avatar">{m.payee.slice(0, 1).toUpperCase()}</span>
                <div>
                  <strong>{m.payee}</strong>{#if m.reviewReason}<small>{m.reviewReason}</small>{/if}
                </div>
              </div></td
            ><td dir="auto"
              >{#each m.identifiers as identifier (identifier)}<div>{identifier}</div>{/each}</td
            ><td
              ><span class="tag"
                >{catalog.categories.find((c: any) => c.id === m.category_id)?.name ??
                  'Uncategorized'}</span
              ></td
            ><td
              >{m.source === 'local'
                ? 'Your edit'
                : m.source === 'actual'
                  ? 'Actual history'
                  : m.source === 'ai'
                    ? 'AI suggestion'
                    : 'SMS'}</td
            ><td class="muted">{when(m.updated_at)}</td><td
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
      <p>Remove {deleting.payee} and its saved identifiers from sms2actual?</p>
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
