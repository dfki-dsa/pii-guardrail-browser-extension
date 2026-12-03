<script lang="ts">
	import { onDestroy } from 'svelte';
	import { get, type Writable } from 'svelte/store';
	import { EntityMap } from '../../shared/entity-map';
	import { scanDocument, splitFilename, type SegmentSpan } from '../../shared/file-formats';
	import {
		createRuntimeDetect,
		prepareFile,
		restorePreparedFile,
		sanitizePreparedFile,
		unsupportedReasonText,
		type PreparedFile,
	} from '../../shared/file-review/file-pipeline';
	import { loadIdentityVault, type IdentityVaultData } from '../../shared/identity-vault';
	import type { Settings } from '../../shared/message-types';
	import { downloadFile } from '../../ui/file-guard-dialogs/file-guard-dialogs';
	import {
		FILE_REVIEW_STYLES,
		mountFileReview,
		type FileReviewHandle,
		type FileReviewPreview,
	} from '../../ui/file-review-overlay/file-review-view';
	import CardHeading from '../../popup/components/CardHeading.svelte';

	let {
		settings,
		vaultData,
		commitVault,
	}: {
		settings: Writable<Settings | null>;
		vaultData: Writable<IdentityVaultData>;
		commitVault: (vault: IdentityVaultData) => Promise<void>;
	} = $props();

	type Mode = 'sanitize' | 'restore';
	type Phase = 'idle' | 'working' | 'review';

	let mode = $state<Mode>('sanitize');
	let phase = $state<Phase>('idle');
	let progress = $state('');
	let message = $state('');
	let messageTone = $state<'info' | 'error'>('info');
	let dragOver = $state(false);
	let reviewHost: HTMLDivElement | undefined = $state();
	let fileInput: HTMLInputElement | undefined = $state();

	let vaultOn = $derived($settings?.identityVaultEnabled ?? true);

	let review: FileReviewHandle | null = null;
	let scanAbort: AbortController | null = null;
	// With cross-session memory off there is no vault to number against; one
	// map per visit keeps tokens consistent across the files sanitized here.
	let sessionMap = new EntityMap();

	function say(text: string, tone: 'info' | 'error' = 'info'): void {
		message = text;
		messageTone = tone;
	}

	function closeReview(): void {
		review?.destroy();
		review = null;
		reviewHost?.replaceChildren();
		phase = 'idle';
	}

	function cancelScan(): void {
		scanAbort?.abort();
	}

	onDestroy(() => {
		scanAbort?.abort();
		review?.destroy();
	});

	async function handleFile(file: File): Promise<void> {
		if (phase === 'working') return;
		closeReview();
		say('');
		const current = get(settings);
		if (!current) {
			say('Settings are still loading. Try again in a moment.', 'error');
			return;
		}

		phase = 'working';
		progress = `Reading ${file.name}`;
		try {
			const prepared = await prepareFile(file);
			if (prepared.kind === 'image') {
				say(`${file.name} is an image. Images are not read.`, 'error');
				return;
			}
			if (prepared.kind === 'unsupported') {
				say(`${file.name} cannot be read here: ${unsupportedReasonText(prepared.reason)}.`, 'error');
				return;
			}
			if (mode === 'restore') {
				restore(prepared.file);
				return;
			}
			await scanAndReview(prepared.file, current);
		} catch (error) {
			say(`${file.name} could not be processed: ${error instanceof Error ? error.message : String(error)}`, 'error');
		} finally {
			if (phase === 'working') phase = 'idle';
			progress = '';
			scanAbort = null;
		}
	}

	function restore(prepared: PreparedFile): void {
		if (!vaultOn) {
			say('Restoring needs the identity vault, and cross-session memory is off.', 'error');
			return;
		}
		const restored = restorePreparedFile(prepared, get(vaultData));
		if (!restored.ok) {
			say(`${prepared.name} could not be restored: ${restored.reason}`, 'error');
			return;
		}
		if (restored.restoredSegments === 0) {
			say(`No replacements known to your identity vault were found in ${prepared.name}.`);
			return;
		}
		const { stem, extension } = splitFilename(restored.filename);
		const name = `${stem}.restored${extension}`;
		downloadFile(new Blob([restored.bytes as BlobPart], { type: prepared.mimeType }), name);
		say(`Saved ${name} with the original values put back. It contains personal data again.`);
	}

	async function scanAndReview(prepared: PreparedFile, current: Settings): Promise<void> {
		scanAbort = new AbortController();
		const scanned = await scanDocument(
			{ segments: prepared.segments, format: prepared.format },
			{
				detect: createRuntimeDetect(() => get(settings) ?? current),
				settings: current,
				signal: scanAbort.signal,
				onProgress: ({ completedWindows, totalWindows }) => {
					progress =
						totalWindows > 1
							? `Scanning ${prepared.name} (part ${Math.min(totalWindows, completedWindows + 1)} of ${totalWindows})`
							: `Scanning ${prepared.name}`;
				},
			},
		);

		if (scanned.status === 'canceled') {
			say('Scan canceled.');
			return;
		}
		if (scanned.status === 'error') {
			// A scan that failed is not a clean scan: no review is offered.
			say(`${prepared.name} could not be scanned, so it was not reviewed. Choose the file again to retry.`, 'error');
			return;
		}
		if (!reviewHost) return;

		const context = () => ({
			...(vaultOn ? { vault: get(vaultData) } : {}),
			defaultMode: current.defaultReplacementMode,
			entityMap: sessionMap,
		});

		const mountPoint = document.createElement('div');
		reviewHost.replaceChildren(mountPoint);
		const shadow = mountPoint.attachShadow({ mode: 'open' });
		const style = document.createElement('style');
		style.textContent = FILE_REVIEW_STYLES;
		shadow.appendChild(style);

		phase = 'review';
		review = mountFileReview(
			shadow,
			{
				fileName: prepared.name,
				format: prepared.format,
				fallbackPlainText: prepared.doc.fallbackPlainText,
				...(prepared.doc.fallbackReason ? { fallbackReason: prepared.doc.fallbackReason } : {}),
				nerParticipated: scanned.nerParticipated,
				segments: prepared.segments,
				spans: scanned.spans,
				replacementMode: current.defaultReplacementMode,
				vaultEnabled: vaultOn,
			},
			{
				preview: (spans): FileReviewPreview => {
					const trial = sanitizePreparedFile(prepared, spans, context());
					return trial.ok
						? {
								ok: true,
								filename: trial.filename,
								newIdentities: trial.recordsCreated.length,
								typeChanges: trial.typeChanged.length,
								formulaGuarded: trial.formulaGuarded.length,
							}
						: { ok: false, reason: trial.reason, filename: prepared.name, newIdentities: 0, typeChanges: 0, formulaGuarded: 0 };
				},
				onConfirm: (spans) => {
					void confirm(prepared, spans, current);
				},
				onUploadOriginal: () => closeReview(),
				onCancel: () => closeReview(),
			},
			{ confirm: 'Download sanitized file', original: null, cancel: 'Close' },
		);
	}

	/**
	 * Rebuild against the vault as it is in storage now, not the copy this page
	 * has held since it loaded or since the review opened: a chat tab may have
	 * saved identities in the meantime, and writing the older copy back would
	 * drop them and hand their placeholders to someone else.
	 */
	async function confirm(prepared: PreparedFile, spans: readonly SegmentSpan[], current: Settings): Promise<void> {
		let latest: IdentityVaultData | undefined;
		try {
			latest = vaultOn ? await loadIdentityVault() : undefined;
		} catch (error) {
			say(`The identity vault could not be read, so no file was written: ${error instanceof Error ? error.message : String(error)}`, 'error');
			return;
		}
		await finish(
			prepared,
			spans.length,
			sanitizePreparedFile(prepared, spans, {
				...(latest ? { vault: latest } : {}),
				defaultMode: current.defaultReplacementMode,
				entityMap: sessionMap,
			}),
		);
	}

	async function finish(
		prepared: PreparedFile,
		selected: number,
		result: ReturnType<typeof sanitizePreparedFile>,
	): Promise<void> {
		if (!result.ok) {
			say(`${prepared.name} could not be rewritten safely: ${result.reason}`, 'error');
			return;
		}
		if (selected === 0) {
			say('Nothing was selected, so there is nothing to replace.');
			return;
		}
		try {
			// The vault is saved before the file is: a sanitized copy whose
			// tokens were never stored could not be restored.
			if (result.vault) await commitVault(result.vault);
			sessionMap = result.entityMap;
		} catch (error) {
			say(`The identity vault could not be saved, so no file was written: ${error instanceof Error ? error.message : String(error)}`, 'error');
			return;
		}
		downloadFile(new Blob([result.bytes as BlobPart], { type: prepared.mimeType }), result.filename);
		closeReview();
		say(`Saved ${result.filename} with ${result.replacedCount} ${result.replacedCount === 1 ? 'item' : 'items'} replaced.`);
	}

	function onPicked(event: Event & { currentTarget: HTMLInputElement }): void {
		const file = event.currentTarget.files?.[0];
		event.currentTarget.value = '';
		if (file) void handleFile(file);
	}

	function onDrop(event: DragEvent): void {
		event.preventDefault();
		dragOver = false;
		const file = event.dataTransfer?.files?.[0];
		if (file) void handleFile(file);
	}

	function onDragOver(event: DragEvent): void {
		event.preventDefault();
		dragOver = true;
	}
</script>

<article class="card" id="sanitize">
	<CardHeading title="Document sanitizer" hint="Experimental" />
	<div class="body">
		<p class="hint">
			Sanitize a <code>.txt</code>, <code>.md</code>, <code>.csv</code> or <code>.json</code> file here and save the
			result to disk, then attach it wherever you like. The file is read and scanned on this device and is not
			uploaded anywhere. Works for any site, including pages where in-page upload review cannot see the file picker.
		</p>

		<div class="modes" role="radiogroup" aria-label="What to do with the file">
			<label><input type="radio" name="pg-sanitizer-mode" value="sanitize" bind:group={mode} disabled={phase !== 'idle'} /> Replace personal data</label>
			<label><input type="radio" name="pg-sanitizer-mode" value="restore" bind:group={mode} disabled={phase !== 'idle'} /> Restore placeholders in a file</label>
		</div>
		{#if mode === 'restore'}
			<p class="hint">
				For a file a model wrote that still holds placeholders or synthetic values: originals from your identity vault
				are put back and the result is saved as a new file.
			</p>
		{:else if !vaultOn}
			<p class="hint warn">
				Cross-session memory is off, so replacements made here are not stored and cannot be restored later.
			</p>
		{/if}

		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			class={['drop', dragOver && 'over']}
			ondragover={onDragOver}
			ondragleave={() => (dragOver = false)}
			ondrop={onDrop}
		>
			<span>Drop one file here, or</span>
			<button type="button" class="pick" disabled={phase === 'working'} onclick={() => fileInput?.click()}>Choose file</button>
			<input
				bind:this={fileInput}
				id="pg-sanitizer-file"
				type="file"
				accept=".txt,.md,.csv,.json"
				hidden
				onchange={onPicked}
			/>
		</div>

		{#if phase === 'working'}
			<p class="status" role="status">
				{progress}…
				<button type="button" class="link" onclick={cancelScan}>Cancel</button>
			</p>
		{/if}
		{#if message}
			<p class={['status', messageTone === 'error' && 'error']} role="status">{message}</p>
		{/if}

		<div class={['review', phase === 'review' && 'open']} bind:this={reviewHost}></div>
	</div>
</article>

<style>
	.card { margin-bottom: 12px; overflow: hidden; border: var(--border-hairline); border-radius: var(--radius-lg); background: var(--color-card); }
	.body { padding: 14px; }
	.hint { margin: 0 0 10px; color: var(--color-muted); font-size: 12px; line-height: 1.5; }
	.hint.warn { color: #92400e; }
	.hint code {
		padding: 1px 5px;
		border-radius: 3px;
		background: var(--color-surface);
		color: var(--color-ink);
		font-family: var(--font-mono);
		font-size: 11px;
	}
	.modes { display: flex; flex-wrap: wrap; gap: 16px; margin: 0 0 10px; font-size: 13px; }
	.modes label { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }
	.drop {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 10px;
		padding: 22px 14px;
		border: 1px dashed rgb(14 23 38 / 24%);
		border-radius: var(--radius-md);
		background: var(--color-surface);
		color: var(--color-muted);
		font-size: 13px;
	}
	.drop.over { border-color: var(--color-accent); background: #eff6ff; }
	.pick {
		padding: 7px 12px;
		border: 1px solid var(--color-accent);
		border-radius: var(--radius-md);
		background: var(--color-accent);
		color: white;
		font-size: 12px;
		font-weight: 600;
		cursor: pointer;
	}
	.pick:disabled { opacity: 0.5; cursor: not-allowed; }
	.status { margin: 10px 0 0; font-size: 13px; }
	.status.error { color: #991b1b; }
	.link { border: 0; background: transparent; color: var(--color-accent); font-size: 12px; cursor: pointer; }
	.review { display: none; margin-top: 12px; border: var(--border-hairline); border-radius: var(--radius-md); overflow: hidden; }
	.review.open { display: block; }
</style>
