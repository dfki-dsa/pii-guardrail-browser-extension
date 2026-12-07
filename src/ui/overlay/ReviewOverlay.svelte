<script lang="ts">
  import type { EntityType } from '../../shared/message-types';
  import { REVIEW_POPUP_DISCLAIMER } from '../../shared/project-links';
  import AutoModeInfo from '../shared/AutoModeInfo.svelte';
  import { undoIcon } from '../shared/icons';
  import type { OverlayModel } from './overlay-model';
  import OverlayHeader from './components/OverlayHeader.svelte';
  import TextTabs from './components/TextTabs.svelte';
  import EntityList from './components/EntityList.svelte';
  import ConfidenceSlider from './components/ConfidenceSlider.svelte';
  import MarkOverlay from './components/MarkOverlay.svelte';
  import DismissMenu from './components/DismissMenu.svelte';

  let {
    model,
    shadowRoot,
  }: { model: OverlayModel; shadowRoot: ShadowRoot } = $props();

  // Model is created once and passed in as a stable reference for the
  // overlay's lifetime, so destructuring its store fields is safe.
  // svelte-ignore state_referenced_locally
  const { totalCount, enabledCount, highlightedHtml, previewText, confidenceThreshold, selectedSnippet, dismissMenu, spanStates, autoMode } = model;

  // Opened to look back at a paste that was already replaced automatically,
  // rather than to decide about one still being held. The pop-up looks the
  // same either way; only what closing it means differs.
  // svelte-ignore state_referenced_locally
  const replaced = model.context === 'replaced';

  function toggleSpanByIndex(index: number) {
    const current = $spanStates[index];
    if (!current) return;
    model.toggle(index, !current.enabled);
  }

  // The selected text and its UTF-16 offsets within model.originalText, so
  // the exact occurrence the user highlighted is marked.
  function readSelectionFromOriginal(): { text: string; start: number; end: number } | null {
    const sel =
      (shadowRoot as unknown as { getSelection?: () => Selection | null }).getSelection?.() ??
      window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    const container = (range.commonAncestorContainer as Element | Text).nodeType === 1
      ? (range.commonAncestorContainer as Element)
      : range.commonAncestorContainer.parentElement;
    const root = container?.closest('.pg-original-text');
    if (!root) return null;
    const rawText = range.toString();
    const trimmed = rawText.trim();
    if (!trimmed) return null;
    const preRange = document.createRange();
    preRange.setStart(root, 0);
    preRange.setEnd(range.startContainer, range.startOffset);
    const leadingWs = rawText.length - rawText.trimStart().length;
    const start = preRange.toString().length + leadingWs;
    return { text: trimmed, start, end: start + trimmed.length };
  }

  $effect(() => {
    function onSelectionChange() {
      model.setSelectedSnippet(readSelectionFromOriginal());
    }
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  });

  function onMarkAdd(text: string, type: EntityType) {
    model.addManual(text, type, model.selectedRange ?? undefined);
  }
</script>

<div class="pg-overlay-backdrop">
  <div class="pg-overlay">
    <OverlayHeader
      totalCount={$totalCount}
      timingMs={model.timings?.totalMs}
      {replaced}
      onClose={() => model.cancel()}
    />

    <div class="pg-overlay-body">
      <TextTabs
        highlightedHtml={$highlightedHtml}
        previewText={$previewText}
        replacedCount={$enabledCount}
        onToggleSpan={toggleSpanByIndex}
      />

      <article class="pg-card">
        <div class="pg-card-head">
          <span class="pg-card-title">Entities</span>
          <span class="pg-card-badge">{$enabledCount} of {$totalCount}</span>
        </div>
        <div class="pg-card-body">
          <EntityList {model} />
        </div>
        <div class="pg-card-foot">
          <ConfidenceSlider value={$confidenceThreshold} onChange={(v) => model.setThreshold(v)} />
        </div>
      </article>

      {#if $selectedSnippet}
        <MarkOverlay
          snippet={$selectedSnippet}
          onCancel={() => model.setSelectedSnippet(null)}
          onAdd={onMarkAdd}
        />
      {/if}
    </div>

    <footer class="pg-footer">
      <div class="pg-auto-mode">
        <button
          type="button"
          role="switch"
          id="pg-auto-mode-toggle"
          class="pg-switch"
          class:pg-switch-on={$autoMode}
          aria-checked={$autoMode}
          aria-labelledby="pg-auto-mode-label"
          aria-describedby="pg-auto-mode-tip"
          onclick={() => model.setAutoMode(!$autoMode)}
        ><span class="pg-switch-knob"></span></button>
        <span class="pg-auto-mode-title" id="pg-auto-mode-label">Auto-mode</span>
        <AutoModeInfo tipId="pg-auto-mode-tip" buttonId="pg-auto-mode-info" placement="above" />
      </div>

      <div class="pg-footer-actions">
        <button
          type="button"
          class="pg-btn pg-btn-secondary"
          id="pg-paste-original-btn"
          onclick={() => model.pasteOriginal()}
        >
          {@html undoIcon('pg-btn-icon')}
          <span>Restore original</span>
        </button>
        <button
          type="button"
          class="pg-btn pg-btn-primary"
          id="pg-confirm-btn"
          title="Enter"
          onclick={() => model.primary()}
        >Replace and paste</button>
      </div>
    </footer>

    <p class="pg-disclaimer">{REVIEW_POPUP_DISCLAIMER}</p>

  </div>

  {#if $dismissMenu}
    <DismissMenu
      menu={$dismissMenu}
      {shadowRoot}
      onChoose={(persist) => model.confirmDismiss(persist)}
      onClose={() => model.closeDismissMenu()}
    />
  {/if}
</div>
