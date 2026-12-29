<script lang="ts">
	import type { Writable } from 'svelte/store';
	import Toggle from './Toggle.svelte';

	let {
		fileUploadGuardEnabled,
		setFileUploadGuardEnabled,
		openDocumentSanitizer,
	}: {
		fileUploadGuardEnabled: Writable<boolean>;
		setFileUploadGuardEnabled: (enabled: boolean) => Promise<void>;
		openDocumentSanitizer: () => void;
	} = $props();
</script>

<article class="card" id="experimental-card">
	<div class="head"><span>Experimental</span><span class="experimental-badge">EXPERIMENTAL</span></div>
	<div class="row">
		<div>
			<div class="row-label">Document upload review</div>
			<div class="row-meta">
				Review .txt, .md, .csv, .json, .docx, .xlsx and .pdf files before they are attached on a supported chat site.
				Other file types ask before uploading. Off by default.
			</div>
		</div>
		<Toggle
			size="sm"
			checked={$fileUploadGuardEnabled}
			onchange={(checked) => setFileUploadGuardEnabled(checked)}
			label="Document upload review"
		/>
	</div>
	<div class="divider"></div>
	<button type="button" class="link-row" onclick={openDocumentSanitizer}>
		<span class="row-label">Open Document Sanitizer ›</span>
		<span class="right"><span class="count">works on any site</span></span>
	</button>
</article>

<style>
	.card { overflow: hidden; border: var(--border-hairline); border-radius: var(--radius-lg); background: white; }
	.head { display: flex; justify-content: space-between; padding: 11px 12px; border-bottom: 1px solid var(--color-border); }
	.head span { font-size: 12px; font-weight: 600; }
	.head .experimental-badge { padding: 1px 6px; border-radius: 999px; background: #fef3c7; color: #92400e; font-size: 9px; font-weight: 700; letter-spacing: 0.6px; }
	.row, .link-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 12px; }
	.link-row { width: 100%; border: 0; background: transparent; color: var(--color-ink); cursor: pointer; }
	.row-label { font-size: 13px; font-weight: 500; }
	.row-meta { color: var(--color-muted); font-size: 11px; }
	.count { color: var(--color-muted); font-family: var(--font-mono); font-size: 11px; font-weight: 600; }
	.divider { height: 1px; background: var(--color-border); }
	.right { display: flex; align-items: center; gap: 8px; }
</style>
