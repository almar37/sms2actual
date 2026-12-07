<script lang="ts">
  import { modal } from './modal.js';
  import { onMount } from 'svelte';
  import { api, money, when, actions } from './api.js';
  import Icon from './Icon.svelte';
  import LearnFormat from './LearnFormat.svelte';
  import MerchantEditor, {
    type MerchantEditorSeed,
    type MerchantSaveResult,
  } from './MerchantEditor.svelte';
  import type { MerchantView } from '../../src/merchant-catalog.js';
  import { merchantKey, merchantReviewReason } from '../../src/merchant-identity.js';
  let {
    catalog,
    notify,
    navigate,
  }: { catalog: any; notify: (message: string) => void; navigate: (page: string) => void } =
    $props();
  let data = $state<any>(null),
    search = $state(''),
    status = $state('all'),
    sort = $state('received_at'),
    direction = $state('desc'),
    page = $state(1),
    error = $state(''),
    busy = $state(false),
    selected = $state<any>(null),
    form = $state<any>({}),
    reviewError = $state(''),
    merchantEditor = $state<MerchantEditorSeed | null>(null),
    merchantLoading = $state(false),
    categoryCleared = $state(false);
  let deletion = $state<any>(null),
    deletionPlan = $state<any>(null),
    deletionLoading = $state(false),
    deletionBusy = $state(false),
    deletionError = $state(''),
    deleteChoice = $state('keep');
  let deleteDialog = $state<HTMLDialogElement>();
  let deletionRequest = 0;
  async function prepareDelete(event?: any) {
    if (deletionBusy) return;
    if (event) deletion = event;
    const request = ++deletionRequest,
      id = deletion.id;
    deletionPlan = null;
    deletionError = '';
    deleteChoice = 'keep';
    deletionLoading = true;
    try {
      const plan = await api('/api/console/events/' + encodeURIComponent(id) + '/deletion');
      if (request === deletionRequest && deletion?.id === id) deletionPlan = plan;
    } catch (e) {
      if (request === deletionRequest) deletionError = (e as Error).message;
    } finally {
      if (request === deletionRequest) deletionLoading = false;
    }
  }
  async function deleteMessage(event: SubmitEvent) {
    event.preventDefault();
    if (!deletionPlan || deletionBusy) return;
    deletionBusy = true;
    deletionError = '';
    const id = deletion.id;
    try {
      const result = await api(
        '/api/console/events/' + encodeURIComponent(id),
        {
          confirmation: 'DELETE',
          deleteActual: deleteChoice === 'delete',
          eventRevision: deletionPlan.eventRevision,
          actualRevision: deleteChoice === 'delete' ? deletionPlan.revision : undefined,
        },
        'DELETE',
      );
      if (selected?.id === id) selected = null;
      deletionBusy = false;
      deletion = null;
      notify(
        result.deletedActual
          ? 'SMS and linked Actual entries deleted.'
          : 'SMS deleted. Actual transactions kept.',
      );
      if (data?.events?.length === 1 && page > 1) page--;
      await load();
    } catch (e) {
      deletionError = (e as Error).message;
    } finally {
      deletionBusy = false;
    }
  }
  type MerchantOption = Pick<MerchantView, 'id' | 'payee' | 'identifiers' | 'category_id'>;
  let merchants = $state<MerchantOption[]>([]),
    merchantOpen = $state(false),
    merchantIndex = $state(-1);
  const merchantSuggestions = $derived.by(() => {
    const query = String(form.payee ?? '')
      .normalize('NFKC')
      .trim()
      .toLocaleLowerCase();
    return merchants.filter((merchant) =>
      [merchant.payee, ...merchant.identifiers].some((value) =>
        value.normalize('NFKC').toLocaleLowerCase().includes(query),
      ),
    );
  });
  function chooseMerchant(merchant: MerchantOption) {
    form.payee = merchant.payee;
    form.merchantId = merchant.id;
    if (!linkedTransfer) {
      form.categoryId = merchant.category_id ?? '';
      categoryCleared = false;
    }
    merchantOpen = false;
    merchantIndex = -1;
  }
  async function editMerchant() {
    const eventId = selected.id,
      payee = form.payee,
      merchantId = form.merchantId;
    merchantOpen = false;
    merchantLoading = true;
    reviewError = '';
    try {
      const available = (await api<{ merchants: MerchantView[] }>('/api/console/merchants'))
        .merchants;
      if (selected?.id !== eventId || form.payee !== payee || form.merchantId !== merchantId)
        return;
      const existing = available.find((merchant: MerchantOption) =>
        form.merchantId
          ? merchant.id === form.merchantId
          : [merchant.payee, ...merchant.identifiers].some(
              (value) => merchantKey(value) === merchantKey(form.payee),
            ),
      );
      if (form.merchantId && !existing)
        throw new Error('This merchant changed. Reopen this message before editing it.');
      const typedName = form.payee.trim();
      const descriptor: string = selected.parsed?.payee ?? selected.reviewDraft?.payee ?? '';
      const descriptorKey = merchantKey(descriptor);
      const identifiers = [typedName];
      if (
        !merchantReviewReason(descriptor) &&
        descriptorKey !== merchantKey(typedName) &&
        !available.some((merchant) =>
          merchant.identifiers.some((identifier) => merchantKey(identifier) === descriptorKey),
        )
      )
        identifiers.unshift(descriptor);
      merchantEditor = existing ?? {
        payee: typedName,
        identifiers,
        category_id: form.categoryId || null,
      };
    } catch (e) {
      reviewError = (e as Error).message;
    } finally {
      merchantLoading = false;
    }
  }
  async function merchantSaved(result: MerchantSaveResult) {
    const before = selected.actualSync;
    form.payee = result.merchant.payee;
    form.merchantId = result.merchant.id;
    if (!linkedTransfer) {
      form.categoryId = result.merchant.category_id ?? '';
      categoryCleared = !result.merchant.category_id;
    }
    try {
      const refreshed = await api('/api/console/events/' + encodeURIComponent(selected.id));
      merchants = refreshed.merchantOptions;
      if (imported) {
        const current = refreshed.actualSync;
        const expectedRename =
          before?.revisionWithoutPayee &&
          current?.revisionWithoutPayee === before.revisionWithoutPayee &&
          current.form?.payee === result.merchant.payee;
        if (!current?.revision || (current.revision !== before?.revision && !expectedRename))
          throw new Error('The transaction changed in Actual. Reopen this message before saving.');
        selected.actualSync = current;
      }
    } catch (e) {
      reviewError = (e as Error).message;
      if (imported) selected.actualSync = { ...before, revision: undefined, error: reviewError };
    }
    merchantEditor = null;
    notify(
      `Merchant saved. ${result.updated ? result.updated + ' SMS payees updated in Actual. ' : ''}Future messages will use this name.`,
    );
  }
  function merchantKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape' && merchantOpen) {
      event.preventDefault();
      event.stopPropagation();
      merchantOpen = false;
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      merchantOpen = true;
      merchantIndex = Math.max(
        0,
        Math.min(
          merchantSuggestions.length - 1,
          merchantIndex + (event.key === 'ArrowDown' ? 1 : -1),
        ),
      );
      document
        .getElementById('merchant-option-' + merchantIndex)
        ?.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter' && merchantOpen && merchantIndex >= 0) {
      const merchant = merchantSuggestions[merchantIndex];
      if (merchant) {
        event.preventDefault();
        chooseMerchant(merchant);
      }
    }
  }
  let searchTimer: ReturnType<typeof setTimeout>;
  const transfer = $derived(['transfer_in', 'transfer_out', 'card_payment'].includes(form.kind));
  const linkedTransfer = $derived(transfer && Boolean(form.targetAccountId));
  const imported = $derived(
    selected &&
      (selected.status === 'imported' ||
        selected.status === 'imported_review' ||
        selected.actual_transaction_id),
  );
  const statuses = [
    'all',
    'needs_review',
    'unsupported_format',
    'failed',
    'imported',
    'imported_review',
    'queued',
    'processing',
    'ignored',
  ];
  const label = (s: string) => s.replaceAll('_', ' ');
  function bankName(event: any) {
    const bankId = event.parsed?.bank ?? event.summary?.bank;
    const sender = event.input?.sender as string | undefined;
    const name = sender?.replace(/\s+/gu, ' ').trim().toLowerCase();
    const knownBank = bankId
      ? catalog.banks.find((bank: any) => bank.id === bankId)
      : catalog.banks.find((bank: any) =>
          bank.senders.some(
            (alias: string) => alias.replace(/\s+/gu, ' ').trim().toLowerCase() === name,
          ),
        );
    return knownBank?.name ?? sender ?? 'Unknown sender';
  }
  async function load() {
    busy = true;
    try {
      data = await api(
        '/api/console/events?' +
          new URLSearchParams({ search, status, sort, direction, page: String(page) }),
      );
      error = '';
    } catch (e) {
      error = (e as Error).message;
    } finally {
      busy = false;
    }
  }
  function filter() {
    page = 1;
    void load();
  }
  function searchChanged() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(filter, 250);
  }
  function order(column: string) {
    direction = sort === column && direction === 'desc' ? 'asc' : 'desc';
    sort = column;
    void load();
  }
  async function open(id: string) {
    try {
      selected = await api('/api/console/events/' + encodeURIComponent(id));
      merchants = selected.merchantOptions;
      reviewError = '';
      merchantOpen = false;
      merchantIndex = -1;
      merchantEditor = null;
      categoryCleared = selected.categoryExplicitlyCleared === true;
      const tx = selected.parsed ?? selected.reviewDraft;
      form = {
        kind: tx?.kind ?? '',
        accountId: selected.sourceAccountId ?? '',
        amount:
          tx?.principalCents != null || tx?.amountCents != null
            ? Math.abs(tx.principalCents ?? tx.amountCents) / 100
            : '',
        fee: (tx?.feeCents ?? 0) / 100,
        payee: selected.merchant?.payee ?? tx?.payee ?? '',
        merchantId: selected.merchant?.id ?? '',
        categoryId: selected.categoryId ?? '',
        targetAccountId: selected.targetAccountId ?? '',
        notes: selected.notes,
      };
      if (selected.actualSync?.form) {
        const current = selected.actualSync.form;
        categoryCleared = !current.categoryId;
        form = {
          ...form,
          kind: current.kind,
          accountId: current.accountId,
          amount: current.amountCents / 100,
          fee: current.feeCents / 100,
          payee: current.payee,
          categoryId: current.categoryId ?? '',
          targetAccountId: current.targetAccountId ?? '',
          merchantId: merchants.find((merchant) => merchant.payee === current.payee)?.id ?? '',
          notes: current.notes,
        };
      }
    } catch (e) {
      notify((e as Error).message);
    }
  }
  async function submit(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    reviewError = '';
    try {
      const saved = await api(
        '/api/console/events/' + encodeURIComponent(selected.id) + '/action',
        {
          kind: form.kind,
          accountId: form.accountId,
          amountCents: Math.round(Number(form.amount) * 100),
          feeCents: transfer ? Math.round(Number(form.fee) * 100) : 0,
          payee: form.payee,
          merchantId: form.merchantId || undefined,
          categoryId: linkedTransfer ? undefined : categoryCleared ? null : form.categoryId,
          targetAccountId: transfer && form.targetAccountId ? form.targetAccountId : undefined,
          occurredAt:
            selected.input?.receivedAt ??
            selected.actualSync?.form?.occurredAt ??
            selected.parsed?.occurredAt,
          notes: form.notes,
          actualRevision: selected.actualSync?.revision,
        },
      );
      selected = null;
      notify(
        saved.updated
          ? 'Transaction updated in Actual.'
          : 'Review saved. Message queued for import.',
      );
      await load();
    } catch (e) {
      reviewError = (e as Error).message;
    } finally {
      busy = false;
    }
  }
  function makeTemplate() {
    sessionStorage.setItem(
      'sms2actual-template-draft',
      JSON.stringify({
        message: selected.input.message,
        sender: selected.input.sender ?? '',
        kind: form.kind,
        bank: catalog.settings.accounts.find((a: any) => a.id === form.accountId)?.match.bank ?? '',
        receivedAt: selected.input.receivedAt,
        categoryId: linkedTransfer ? '' : form.categoryId,
      }),
    );
    navigate('templates');
  }
  onMount(() => {
    void load();
    const timer = setInterval(() => void load(), 15000);
    return () => {
      clearInterval(timer);
      clearTimeout(searchTimer);
    };
  });
</script>

<div class="page-heading inbox-heading">
  <div>
    <span class="eyebrow">EVERY MESSAGE HAS A STORY</span>
    <h1>SMS inbox<span class="green">.</span></h1>
    <p>See what arrived, where it went, and what needs a little help.</p>
  </div>
  <button onclick={() => void load()} disabled={busy}
    ><Icon name="refresh" size={16} />Refresh</button
  >
</div>
<div class="inbox-summary">
  <span
    ><span class="connection-dot"></span>Last Tasker contact
    <strong>{when(data?.lastTaskerSync)}</strong></span
  ><span
    >{data?.total ?? 0} messages{search || status !== 'all'
      ? ' matching filters'
      : ' in your inbox'}</span
  >
</div>
{#if error}<div class="error" role="alert">{error}</div>{/if}
<section class="panel inbox-panel">
  <div class="table-toolbar">
    <div class="search-field">
      <Icon name="search" size={18} /><input
        aria-label="Search messages"
        placeholder="Search messages, senders, or IDs…"
        bind:value={search}
        oninput={searchChanged}
      />
    </div>
    <select aria-label="Filter by status" bind:value={status} onchange={filter}
      >{#each statuses as state (state)}<option value={state}
          >{state === 'all' ? 'All statuses' : label(state)}</option
        >{/each}</select
    >
  </div>
  <div class="table-scroll">
    <table class="sms-table">
      <thead
        ><tr
          ><th class="sms-received"
            ><button class="phone-bank" onclick={() => order('sender')}
              >Bank {sort === 'sender' ? (direction === 'desc' ? '↓' : '↑') : ''}</button
            ><button
              aria-label={'Received ' +
                (sort === 'received_at' ? (direction === 'desc' ? '↓' : '↑') : '')}
              onclick={() => order('received_at')}
              ><span class="desktop-message">Received</span><span class="phone-date">Date</span>
              {sort === 'received_at' ? (direction === 'desc' ? '↓' : '↑') : ''}</button
            ></th
          ><th class="sms-sender"
            ><button onclick={() => order('sender')}
              >Sender {sort === 'sender' ? (direction === 'desc' ? '↓' : '↑') : ''}</button
            ></th
          ><th class="sms-message"
            ><span class="desktop-message">Message</span><span class="phone-message"
              >Transaction</span
            ></th
          ><th class="sms-state"
            ><button onclick={() => order('status')}
              >Status {sort === 'status' ? (direction === 'desc' ? '↓' : '↑') : ''}</button
            ></th
          ><th class="number sms-amount">Amount</th><th class="sms-actions"
            ><span class="sr-only">Review</span></th
          ></tr
        ></thead
      ><tbody
        >{#each data?.events ?? [] as event (event.id)}
          {@const transaction = event.summary ?? event.parsed}
          {@const receivedAt = event.input?.receivedAt ?? event.created_at}
          <tr data-event-id={event.id}>
            <td class="nowrap muted sms-received">
              <strong class="phone-bank">{bankName(event)}</strong>
              <time datetime={receivedAt}>{when(receivedAt)}</time>
            </td><td class="sms-sender"
              ><strong>{event.input?.sender ?? 'Unknown sender'}</strong></td
            ><td class="sms-message"
              ><button class="message-preview" onclick={() => void open(event.id)}>
                <span class="desktop-message">{event.input?.message ?? 'Message unavailable'}</span>
                <span class="phone-message">
                  <span class="transaction-kind"
                    >{actions.find(([kind]) => kind === transaction?.kind)?.[1] ??
                      (event.status === 'ignored' ? 'Notification' : 'Message')}</span
                  >
                  {#if transaction?.payee}<strong dir="auto">{transaction.payee}</strong>{/if}
                </span>
              </button>
              {#if event.error}<small class="error-text">{event.error}</small>{/if}</td
            ><td class="sms-state"
              ><strong
                class="phone-amount"
                class:positive={Boolean(transaction?.kind) && (transaction?.amountCents ?? 0) > 0}
                >{money(transaction?.amountCents).replace(/[\u00a0\u202f]/gu, ' ')}</strong
              ><span
                class={'status status-' +
                  (event.categoryNeedsAttention ? 'imported_review' : event.status)}
                >{event.deletionPending
                  ? 'Deletion pending'
                  : event.categoryNeedsAttention
                    ? 'Imported · category needs review'
                    : label(event.status)}</span
              ></td
            ><td class="number sms-amount" class:positive={(event.parsed?.amountCents ?? 0) > 0}
              >{money(event.parsed?.amountCents)}</td
            ><td class="sms-actions"
              ><div class="sms-row-actions">
                <button
                  class="icon-button"
                  aria-label={'Review message from ' + (event.input?.sender ?? 'unknown sender')}
                  onclick={() => void open(event.id)}><Icon name="chevron" size={17} /></button
                ><button
                  class="icon-button danger"
                  aria-label={'Delete message from ' + (event.input?.sender ?? 'unknown sender')}
                  disabled={event.status === 'processing' || deletionBusy}
                  onclick={() => void prepareDelete(event)}><Icon name="trash" size={17} /></button
                >
              </div></td
            ></tr
          >{/each}</tbody
      >
    </table>
  </div>
  {#if !data?.events?.length}<div class="empty">
      <Icon name="sms" size={34} />
      <h3>
        {search || status !== 'all' ? 'No messages match your filters.' : 'Your inbox is ready.'}
      </h3>
      <p>
        {search || status !== 'all'
          ? 'Try another search or status.'
          : 'Connect Tasker to start receiving bank messages.'}
      </p>
      {#if !search && status === 'all'}<button onclick={() => navigate('tasker')}
          >Connect Tasker<Icon name="arrow" size={16} /></button
        >{/if}
    </div>{/if}
  <div class="pagination">
    <span
      >{data?.total ?? 0} messages · Page {page} of {Math.max(
        1,
        Math.ceil((data?.total ?? 0) / 50),
      )}</span
    >
    <div>
      <button
        disabled={page === 1 || busy}
        onclick={() => {
          page--;
          void load();
        }}>Previous</button
      ><button
        disabled={page * 50 >= (data?.total ?? 0) || busy}
        onclick={() => {
          page++;
          void load();
        }}>Next</button
      >
    </div>
  </div>
</section>
{#if selected}<dialog
    class="drawer"
    use:modal
    onclose={() => (selected = null)}
    aria-label="Review message"
  >
    <div class="drawer-heading">
      <div>
        <span class="eyebrow">A CLOSER LOOK</span>
        <h2>Review message</h2>
      </div>
      <button
        class="danger"
        disabled={selected.status === 'processing' || deletionBusy}
        onclick={() => void prepareDelete(selected)}
        ><Icon name="trash" size={16} />Delete SMS</button
      >
      <button class="icon-button" aria-label="Close review" onclick={() => (selected = null)}
        ><Icon name="close" /></button
      >
    </div>
    <div class="drawer-body">
      <div class="sms-original">
        <div>
          <strong>{selected.input?.sender ?? 'Unknown sender'}</strong><small
            >{when(selected.input?.receivedAt)}</small
          >
        </div>
        {#if selected.status !== 'unsupported_format'}<p dir="auto">
            {selected.input?.message}
          </p>{/if}
      </div>
      <div class="detail-meta">
        <span
          class={'status status-' +
            (selected.categoryNeedsAttention ? 'imported_review' : selected.status)}
          >{selected.categoryNeedsAttention
            ? 'Imported · category needs review'
            : label(selected.status)}</span
        ><span class="muted"
          >{selected.parser_reason
            ? label(selected.parser_reason)
            : 'Parser result available below'}</span
        >
      </div>
      {#if selected.error}<div class="error">{selected.error}</div>{/if}
      {#if selected.deletionPending}<div class="info-box">
          A previous Actual deletion did not finish. Use Delete SMS to refresh linked entries and
          retry, or remove only the SMS.
        </div>{/if}
      {#if imported}<div class="info-box">
          Changes saved here update the linked transaction in Actual.
          {#if selected.actualSync?.error}<p class="error-text">{selected.actualSync.error}</p>{/if}
        </div>{/if}
      {#if selected.categoryNeedsAttention}<div class="info-box">
          No category was sent on the original import. Select the correct category below and save to
          Actual.
          {#if selected.categorySuggestion && !selected.categorySuggestion.applied}
            AI suggested {catalog.categories.find(
              (category: any) => category.id === selected.categorySuggestion.categoryId,
            )?.name ?? 'a category'}
            at {Math.round(selected.categorySuggestion.confidence * 100)}% confidence{#if selected.categorySuggestion.threshold != null},
              below the {Math.round(selected.categorySuggestion.threshold * 100)}% threshold{/if}.
            {selected.categorySuggestion.reason}
          {:else if selected.enrichment_status?.startsWith('llm_')}
            Categorization: {label(selected.enrichment_status.replace('llm_', ''))}.
          {/if}
        </div>{/if}
      {#if selected.status === 'needs_review'}<div class="info-box">
          {#if selected.sourceBank}Source bank: {selected.sourceBank}.
          {/if}Check the suggested details and fill any missing fields before approving.
        </div>{/if}
      {#if selected.status === 'unsupported_format'}
        <LearnFormat
          event={selected}
          {catalog}
          onlearned={(ignored) => {
            selected = null;
            notify(
              ignored
                ? 'Ignore rule learned. Matching messages will be ignored.'
                : 'Format learned. This SMS is queued for import; future matching messages will use it.',
            );
            void load();
          }}
        />
      {/if}
      <details open={selected.status !== 'unsupported_format'}>
        <summary
          >{selected.status === 'unsupported_format'
            ? 'Approve just this message without learning'
            : 'Transaction details'}</summary
        >
        <form onsubmit={submit}>
          <div class="form-grid">
            <label
              >Action<select
                bind:value={form.kind}
                required
                onchange={(event) => {
                  if (
                    !['transfer_in', 'transfer_out', 'card_payment'].includes(
                      event.currentTarget.value,
                    )
                  )
                    form.fee = 0;
                }}
                ><option value="" disabled>Select action</option
                >{#each actions as [value, text] (value)}<option {value}>{text}</option
                  >{/each}</select
              ></label
            ><label
              >{form.kind === 'transfer_in'
                ? 'Receiving account'
                : transfer
                  ? 'Source account'
                  : 'Account'}<select bind:value={form.accountId} required
                ><option value="" disabled>Select account</option
                >{#each catalog.settings.accounts as account (account.id)}<option value={account.id}
                    >{account.name}</option
                  >{/each}</select
              ></label
            ><label
              >Amount (SAR)<input
                type="number"
                min="0.01"
                step="0.01"
                bind:value={form.amount}
                required
              /></label
            ><label
              >Fees (SAR)<input
                type="number"
                min="0"
                step="0.01"
                bind:value={form.fee}
                disabled={!transfer}
              />{#if transfer}<small
                  >{linkedTransfer
                    ? 'Fees use your Bank Fees category.'
                    : 'Fees use the same category as this transaction.'}</small
                >{/if}</label
            >
            <div class="full merchant-picker">
              <label for="review-merchant"
                >{form.kind === 'transfer_in' ? 'Payer' : 'Payee / merchant'}</label
              >
              <div class="merchant-input-row">
                <input
                  id="review-merchant"
                  role="combobox"
                  aria-autocomplete="list"
                  aria-expanded={merchantOpen}
                  aria-controls="merchant-options"
                  aria-activedescendant={merchantOpen && merchantIndex >= 0
                    ? 'merchant-option-' + merchantIndex
                    : undefined}
                  aria-describedby="merchant-help"
                  autocomplete="off"
                  bind:value={form.payee}
                  maxlength="100"
                  required={form.kind !== 'transfer_in'}
                  onfocus={() => (merchantOpen = true)}
                  onblur={() => (merchantOpen = false)}
                  oninput={() => {
                    if (form.merchantId && !linkedTransfer) {
                      form.categoryId = '';
                      categoryCleared = false;
                    }
                    form.merchantId = '';
                    merchantOpen = true;
                    merchantIndex = -1;
                  }}
                  onkeydown={merchantKeydown}
                />
                <button
                  type="button"
                  disabled={busy || merchantLoading || !form.payee?.trim()}
                  onclick={editMerchant}>{merchantLoading ? 'Opening…' : 'Edit merchant'}</button
                >
              </div>
              {#if merchantOpen}
                <div
                  id="merchant-options"
                  role="listbox"
                  aria-label="Saved merchants"
                  class="merchant-options"
                >
                  {#each merchantSuggestions as merchant, index (merchant.id)}
                    <button
                      id={'merchant-option-' + index}
                      type="button"
                      role="option"
                      aria-selected={form.merchantId === merchant.id || merchantIndex === index}
                      tabindex="-1"
                      onpointerdown={(event) => event.preventDefault()}
                      onclick={() => chooseMerchant(merchant)}
                      ><strong>{merchant.payee}</strong><small
                        >{merchant.identifiers.join(' · ')}</small
                      ></button
                    >
                  {/each}
                  {#if !merchantSuggestions.length}<p>
                      No saved merchant matches. Save to create this merchant.
                    </p>{/if}
                </div>
              {/if}
              <small id="merchant-help"
                >{form.kind === 'transfer_in'
                  ? 'Search saved merchants or enter a new payer. Leave empty when unidentified.'
                  : 'Search saved names and identifying phrases, or enter a new merchant.'}</small
              >
            </div>
            {#if transfer}<label class="full"
                >{form.kind === 'transfer_in' ? 'Payer account' : 'Payee account'}<select
                  bind:value={form.targetAccountId}
                  ><option value="">External / unknown account</option
                  >{#each catalog.accounts.filter((a: any) => a.id !== form.accountId) as account (account.id)}<option
                      value={account.id}>{account.name}</option
                    >{/each}</select
                ><small
                  >{form.kind === 'transfer_in'
                    ? 'Choose the Actual account that sent the money, when identified.'
                    : 'Choose the Actual account receiving the money, when identified.'} An Actual account
                  creates a linked transfer.</small
                ></label
              >{/if}{#if !linkedTransfer}<label class="full"
                >Category{imported ? ' in Actual' : ''}<select
                  value={categoryCleared ? '__uncategorized' : form.categoryId}
                  onchange={(event) => {
                    categoryCleared = event.currentTarget.value === '__uncategorized';
                    form.categoryId = categoryCleared ? '' : event.currentTarget.value;
                  }}
                  ><option value="">Use merchant mapping / AI</option><option
                    value="__uncategorized">Uncategorized</option
                  >{#each catalog.categories as category (category.id)}<option value={category.id}
                      >{category.name}</option
                    >{/each}</select
                ></label
              >{/if}<label class="full"
              >SMS arrival date and time<input
                value={selected.input?.receivedAt || selected.parsed?.occurredAt
                  ? new Date(
                      selected.input?.receivedAt ?? selected.parsed.occurredAt,
                    ).toLocaleString()
                  : ''}
                readonly
              /></label
            >
            <label class="full"
              >Notes<textarea bind:value={form.notes} maxlength="4000" rows="3"></textarea></label
            >
          </div>
          {#if reviewError}<div class="error" role="alert">{reviewError}</div>{/if}
          <div class="form-actions">
            <button type="button" disabled={!selected.input?.message} onclick={makeTemplate}
              ><Icon name="templates" size={16} />Save as template</button
            ><button
              class="primary"
              disabled={busy ||
                selected.deletionPending ||
                Boolean(imported && !selected.actualSync?.revision)}
              >{busy ? 'Saving…' : imported ? 'Save to Actual' : 'Approve & import'}<Icon
                name="check"
                size={16}
              /></button
            >
          </div>
        </form>
      </details>
      <details>
        <summary>Processing & category support history</summary
        >{#each selected.history ?? [] as entry (entry.id)}<div class="audit-entry">
            <strong>{label(entry.to_status)}</strong><small>{when(entry.created_at)}</small>
            <pre>{JSON.stringify(JSON.parse(entry.details), null, 2)}</pre>
          </div>{/each}{#each selected.enrichmentAttempts ?? [] as attempt (attempt.id)}<div
            class="audit-entry"
          >
            <strong>{label(attempt.status)}</strong><small>{when(attempt.created_at)}</small>
            <pre>{JSON.stringify(JSON.parse(attempt.details), null, 2)}</pre>
          </div>{/each}
      </details>
    </div>
  </dialog>{/if}

{#if merchantEditor && selected}<MerchantEditor
    merchant={merchantEditor}
    {catalog}
    onsaved={merchantSaved}
    onclose={() => (merchantEditor = null)}
  />{/if}

{#if deletion}<dialog
    class="modal"
    use:modal
    bind:this={deleteDialog}
    aria-label="Delete SMS"
    oncancel={(event) => {
      if (deletionBusy) event.preventDefault();
    }}
    onclose={() => {
      if (deletionBusy) deleteDialog?.showModal();
      else deletion = null;
    }}
  >
    <div class="drawer-heading">
      <h2>Delete this SMS?</h2>
      <button
        class="icon-button"
        aria-label="Close deletion confirmation"
        disabled={deletionBusy}
        onclick={() => (deletion = null)}><Icon name="close" /></button
      >
    </div>
    <form class="panel-body" onsubmit={deleteMessage}>
      <p>
        This removes the SMS and its processing logs from sms2actual. Your phone’s inbox is
        unchanged. To restore this SMS later, move the sync checkpoint before it and resync Tasker.
      </p>
      <div class="sms-original">
        <strong>{deletion.input?.sender ?? 'Unknown sender'}</strong>
        <p dir="auto">{deletion.input?.message}</p>
      </div>
      {#if deletionLoading}<p role="status">Checking linked Actual entries…</p>{/if}
      {#if deletionPlan?.error}<div class="info-box">
          Could not check Actual: {deletionPlan.error} You can still delete only the SMS.
        </div>{/if}
      {#if deletionPlan?.transactionIds?.length}
        <label
          >Also delete the associated Actual transaction?<select
            bind:value={deleteChoice}
            disabled={deletionBusy}
          >
            <option value="keep">No — keep Actual entries</option><option
              value="delete"
              disabled={!deletionPlan.canDeleteActual}
              >Yes — delete linked Actual entries too</option
            >
          </select></label
        >
        {#if !deletionPlan.canDeleteActual}<p class="muted small">
            Actual deletion is unavailable. You can keep the entries and delete the SMS.
          </p>{/if}
        <div class="parse-result">
          {#each deletionPlan.transactions as transaction (transaction.id)}<p>
              <strong>{transaction.payee ?? 'Linked transaction'}</strong> · {money(
                transaction.amount,
              )}{#if transaction.accountName}
                · {transaction.accountName}{/if}
            </p>{/each}
        </div>
        {#if deletionPlan.linkedTransfer}<p class="muted small">
            This includes both sides of the linked transfer and any associated fees.
          </p>{:else}<p class="muted small">Any associated fee entry is included.</p>{/if}
        {#if deletionPlan.includesSplits}<p class="muted small">
            Deleting the Actual transaction also removes its split lines.
          </p>{/if}
      {:else if deletionPlan && !deletionPlan.error}<p>
          No linked Actual entries were found. Only the SMS will be removed.
        </p>{/if}
      {#if deletionError}<div class="error" role="alert">{deletionError}</div>{/if}
      <div class="form-actions">
        <button type="button" disabled={deletionBusy} onclick={() => (deletion = null)}
          >Cancel</button
        ><button
          type="button"
          disabled={deletionBusy || deletionLoading}
          onclick={() => void prepareDelete()}>Refresh linked entries</button
        >
        <button class="danger" disabled={deletionBusy || deletionLoading || !deletionPlan}
          >{deletionBusy
            ? 'Deleting…'
            : deleteChoice === 'delete'
              ? 'Delete SMS & Actual entries'
              : 'Delete SMS only'}</button
        >
      </div>
    </form>
  </dialog>{/if}

<style>
  .phone-bank,
  .phone-message,
  .phone-date,
  .phone-amount {
    display: none;
  }
  .sms-row-actions {
    display: flex;
  }
  @media (max-width: 720px) {
    .page-heading .eyebrow,
    .page-heading p {
      display: none;
    }
    .inbox-heading > div {
      flex: 1 1 0;
    }
    .page-heading {
      margin-bottom: 12px;
      gap: 12px;
    }
    .inbox-panel,
    .inbox-panel .table-scroll {
      min-width: 0;
      max-width: 100%;
    }
    .inbox-panel .table-toolbar {
      gap: 10px;
      padding: 10px 12px;
    }
    .inbox-panel .search-field {
      min-width: 0;
      flex: 1;
    }
    .inbox-panel .search-field input {
      min-width: 0;
    }
    .inbox-summary {
      margin-bottom: 10px;
      font-size: 10px;
    }
    .inbox-summary > span:last-child {
      margin-top: 4px;
    }
    .inbox-summary > span:first-child {
      flex-wrap: wrap;
      gap: 5px;
    }
    .sms-table {
      min-width: 0;
      table-layout: fixed;
    }
    .sms-table th,
    .sms-table td {
      padding: 9px 7px;
      vertical-align: top;
    }
    .sms-table th,
    .sms-table th button {
      font-size: 10px;
    }
    .sms-table .sms-sender,
    .sms-table .sms-amount,
    .desktop-message {
      display: none;
    }
    .sms-table .sms-received {
      width: 22%;
      white-space: normal;
      overflow-wrap: anywhere;
    }
    .sms-table th.sms-received button {
      display: block;
      line-height: 1.5;
      text-align: start;
      white-space: nowrap;
    }
    .phone-date {
      display: inline;
    }
    .phone-bank,
    .sms-received time {
      display: block;
    }
    .sms-received .phone-bank {
      color: var(--ink);
      font-size: 12px;
      line-height: 1.4;
    }
    .sms-received time {
      margin-top: 3px;
      font-size: 10px;
      line-height: 1.4;
    }
    .sms-table .sms-state {
      width: 29%;
      text-align: end;
    }
    .phone-amount {
      display: block;
      font-variant-numeric: tabular-nums;
      font-size: 12px;
      line-height: 1.4;
      overflow-wrap: anywhere;
    }
    .sms-state .status {
      max-width: 100%;
      margin-top: 4px;
      padding: 3px 5px;
      white-space: normal;
      text-align: center;
      overflow-wrap: anywhere;
      justify-content: center;
      font-size: 10px;
      line-height: 1.35;
    }
    .sms-table .sms-actions {
      width: 36px;
      padding-inline: 2px;
    }
    .sms-row-actions {
      flex-direction: column;
      align-items: center;
      gap: 1px;
    }
    .sms-row-actions .icon-button {
      width: 32px;
      height: 32px;
      padding: 5px;
    }
    .message-preview {
      display: block;
      min-width: 0;
      max-width: 100%;
      width: 100%;
      text-align: start;
      overflow: visible;
      line-height: 1.4;
    }
    .phone-message,
    .phone-message strong {
      display: block;
      overflow-wrap: anywhere;
    }
    .transaction-kind {
      display: block;
      margin-bottom: 3px;
      color: var(--muted);
      font-size: 10px;
    }
    .phone-message strong {
      font-size: 12px;
      line-height: 1.45;
    }
    .sms-message .error-text {
      display: none;
    }
    .inbox-panel .pagination {
      padding: 10px 12px;
      gap: 8px;
      flex-wrap: wrap;
    }
    .inbox-panel .pagination button {
      padding-inline: 9px;
    }
  }
  .merchant-input-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .merchant-input-row input {
    flex: 1;
    min-width: 0;
    margin: 0;
  }
  .merchant-input-row button {
    flex-shrink: 0;
  }

  .merchant-picker {
    position: relative;
    margin-bottom: 20px;
  }
  .merchant-picker label {
    margin-bottom: 8px;
  }
  .merchant-picker > small {
    display: block;
    margin-top: 8px;
    color: var(--muted);
    font-size: 10px;
  }
  .merchant-options {
    position: absolute;
    z-index: 2;
    top: 68px;
    width: 100%;
    max-height: 240px;
    overflow-y: auto;
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 6px;
    box-shadow: 0 8px 20px rgb(0 0 0 / 12%);
  }
  .merchant-options button {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
    width: 100%;
    padding: 10px 12px;
    border: 0;
    border-radius: 0;
    text-align: start;
  }
  .merchant-options button[aria-selected='true'] {
    background: var(--soft);
  }
  .merchant-options small {
    color: var(--muted);
    white-space: normal;
  }
  .merchant-options p {
    margin: 0;
    padding: 12px;
    color: var(--muted);
    font-size: 12px;
  }
</style>
