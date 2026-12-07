<script lang="ts">
  import { annotationDescriptions, selectionFields } from '../../src/template-selection.js';
</script>

<details class="annotation-help">
  <summary>Annotation reference</summary>
  <dl>
    {#each selectionFields as field (field)}
      <div class="annotation-row">
        <dt><code>{'{' + field + '}'}</code></dt>
        <dd>
          <strong>{annotationDescriptions[field].label}</strong>
          <p>{annotationDescriptions[field].description}</p>
        </dd>
      </div>
    {/each}
  </dl>
</details>

<style>
  .annotation-help {
    margin-block: 12px 20px;
    padding: 0;
    border: 1px solid var(--line);
    border-radius: 7px;
    background: var(--panel);
  }
  summary {
    min-height: 40px;
    padding: 10px 12px;
    font-size: 12px;
  }
  .annotation-help[open] > summary {
    margin-bottom: 0;
    border-bottom: 1px solid var(--line);
  }
  dl {
    margin: 0;
    padding: 0 12px;
  }
  .annotation-row {
    display: grid;
    grid-template-columns: minmax(76px, 100px) minmax(0, 1fr);
    gap: 12px;
    padding-block: 12px;
  }
  .annotation-row + .annotation-row {
    border-top: 1px solid var(--line);
  }
  dt,
  dd {
    margin: 0;
    font-size: 12px;
    line-height: 1.6;
  }
  code {
    font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', monospace;
    color: var(--green);
  }
  p {
    color: var(--muted);
    font-size: 12px;
    overflow-wrap: anywhere;
  }
</style>
