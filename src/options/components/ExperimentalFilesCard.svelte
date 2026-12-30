<script lang="ts">
	import type { Writable } from 'svelte/store';
	import type { IdentityRecord } from '../../shared/identity-vault';
	import type { Settings, UnsupportedFileBehavior } from '../../shared/message-types';
	import CardHeading from '../../popup/components/CardHeading.svelte';
	import Toggle from '../../popup/components/Toggle.svelte';

	let {
		settings,
		records,
		setEnabled,
		setUnsupportedFileBehavior,
		setUnsupportedImageBehavior,
	}: {
		settings: Writable<Settings | null>;
		records: Writable<IdentityRecord[]>;
		setEnabled: (value: boolean) => Promise<void>;
		setUnsupportedFileBehavior: (value: UnsupportedFileBehavior) => Promise<void>;
		setUnsupportedImageBehavior: (value: UnsupportedFileBehavior) => Promise<void>;
	} = $props();

	let enabled = $derived($settings?.fileUploadGuardEnabled ?? false);
	let documents = $derived<UnsupportedFileBehavior>($settings?.unsupportedFileBehavior ?? 'ask');
	let images = $derived<UnsupportedFileBehavior>($settings?.unsupportedImageBehavior ?? 'ask');
	let vaultOn = $derived($settings?.identityVaultEnabled ?? true);
</script>

<article class="card" id="experimental-files">
	<CardHeading title="Document upload review" hint="Experimental" />
	<div class="row">
		<div class="info">
			<span class="row-label">Review attached documents</span>
			<p class="hint">
				When on, a <code>.txt</code>, <code>.md</code>, <code>.csv</code>, <code>.json</code>, <code>.docx</code>,
				<code>.xlsx</code> or <code>.pdf</code> file you attach, drop or paste on a supported chat site is held,
				scanned on this device and shown for review before it reaches the page. A text file is rebuilt with the
				selected items replaced; everything else in it stays as it was. A <code>.docx</code>, <code>.xlsx</code>
				or text-layer <code>.pdf</code> is converted to text (<code>.md</code> or <code>.csv</code>) and the text
				is uploaded; formatting, images and metadata are not kept. Follows the master protection toggle. Off by
				default.
			</p>
			<p class="hint">
				Detection in tables and structured data has not been measured and may miss more than it does in prose.
				Some pages open a file picker the extension cannot see; a warning appears on the page when that happens.
			</p>
		</div>
		<Toggle size="sm" checked={enabled} label="Review attached documents" onchange={(checked) => setEnabled(checked)} />
	</div>

	<div class="divider"></div>
	<div class="row">
		<div class="info">
			<span class="row-label">Documents that cannot be reviewed</span>
			<p class="hint">
				Scanned PDFs without a text layer, older or macro-enabled Office files (<code>.doc</code>,
				<code>.xls</code>, <code>.docm</code>, <code>.xlsm</code>), password-protected documents, files over the
				size limit, and text that is not UTF-8 or UTF-16.
			</p>
		</div>
		<select
			aria-label="Documents that cannot be reviewed"
			value={documents}
			onchange={(event) => setUnsupportedFileBehavior(event.currentTarget.value as UnsupportedFileBehavior)}
		>
			<option value="ask">Ask every time</option>
			<option value="upload-unreviewed">Upload without review</option>
			<option value="block">Don’t upload</option>
		</select>
	</div>

	<div class="divider"></div>
	<div class="row">
		<div class="info">
			<span class="row-label">Images</span>
			<p class="hint">
				Screenshots and photos with readable text are OCR-scanned locally and redacted with solid boxes (EXIF
				removed). Images without readable text follow this setting, remembered apart from documents.
			</p>
		</div>
		<select
			aria-label="Images"
			value={images}
			onchange={(event) => setUnsupportedImageBehavior(event.currentTarget.value as UnsupportedFileBehavior)}
		>
			<option value="ask">Ask every time</option>
			<option value="upload-unreviewed">Upload without review</option>
			<option value="block">Don’t upload</option>
		</select>
	</div>

	<div class="divider"></div>
	<div class="row">
		<div class="info">
			<span class="row-label">Identity vault</span>
			<p class="hint">
				{#if vaultOn}
					{$records.length} {$records.length === 1 ? 'identity' : 'identities'} stored. A file with many distinct
					names can add many at once; the review shows how many and asks again above 200.
				{:else}
					Cross-session memory is off. Replacements in an uploaded file can then only be restored in the same
					browser session.
				{/if}
			</p>
		</div>
	</div>
</article>

<style>
	.card { margin-bottom: 12px; overflow: hidden; border: var(--border-hairline); border-radius: var(--radius-lg); background: var(--color-card); }
	.row { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; padding: 14px; }
	.info { flex: 1; }
	.row-label { display: block; font-size: 13px; font-weight: 500; margin-bottom: 4px; }
	.hint { margin: 0 0 6px; color: var(--color-muted); font-size: 12px; line-height: 1.5; }
	.hint:last-child { margin-bottom: 0; }
	.hint code {
		padding: 1px 5px;
		border-radius: 3px;
		background: var(--color-surface);
		color: var(--color-ink);
		font-family: var(--font-mono);
		font-size: 11px;
	}
	.divider { height: 1px; background: var(--color-border); }
	select {
		padding: 8px 10px;
		border: var(--border-hairline);
		border-radius: var(--radius-md);
		background: var(--color-surface);
		color: var(--color-ink);
		font-size: 13px;
		cursor: pointer;
	}
</style>
