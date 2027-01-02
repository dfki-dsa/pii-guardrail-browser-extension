<script lang="ts">
	import { onDestroy } from 'svelte';
	import { get, type Writable } from 'svelte/store';
	import { scanDocument, splitFilename } from '../../shared/file-formats';
	import {
		alignSpansToOcrWords,
		createRuntimeDetect,
		prepareFile,
		restorePreparedFile,
		sanitizePreparedFile,
		unsupportedReasonText,
		type PreparedFile,
	} from '../../shared/file-review/file-pipeline';
	import type { IdentityVaultData } from '../../shared/identity-vault';
	import type { Settings } from '../../shared/message-types';
	import { createSanitizerSaver, type SanitizerSaveDeps } from '../document-sanitizer-save';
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
		transactVault,
	}: {
		settings: Writable<Settings | null>;
		vaultData: Writable<IdentityVaultData>;
		transactVault: SanitizerSaveDeps['transactVault'];
	} = $props();

	type Mode = 'sanitize' | 'restore';
	type Phase = 'idle' | 'working' | 'review';

	let mode = $state<Mode>('sanitize');
	let phase = $state<Phase>('idle');
	let progress = $state('');
	let progressPercent = $state<number | null>(null);
	let message = $state('');
	let messageTone = $state<'info' | 'error'>('info');
	let dragOver = $state(false);
	let reviewHost: HTMLDivElement | undefined = $state();
	let fileInput: HTMLInputElement | undefined = $state();

	let vaultOn = $derived($settings?.identityVaultEnabled ?? true);

	let review: FileReviewHandle | null = null;
	let scanAbort: AbortController | null = null;
	let activeRunId = 0;

	function say(text: string, tone: 'info' | 'error' = 'info'): void {
		message = text;
		messageTone = tone;
	}

	function closeReview(): void {
		// Whatever save was under way for this review stops where it is.
		saver.invalidate();
		review?.destroy();
		review = null;
		reviewHost?.replaceChildren();
		phase = 'idle';
	}

	// Saving takes a vault read and a vault write. The saver ties each save to
	// the review it was confirmed in, so one that finishes after its review was
	// closed or replaced downloads nothing and leaves the page alone.
	const saver = createSanitizerSaver({
		vaultEnabled: () => vaultOn,
		transactVault: (apply) => transactVault(apply),
		download: downloadFile,
		say,
		closeReview,
	});

	function cancelScan(): void {
		activeRunId += 1;
		scanAbort?.abort();
		if (phase === 'working') {
			phase = 'idle';
			progress = '';
			progressPercent = null;
			say('Scan canceled.');
		}
	}

	onDestroy(() => {
		activeRunId += 1;
		saver.destroy();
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

		const runId = ++activeRunId;
		phase = 'working';
		progress = `Reading ${file.name}`;
		progressPercent = null;
		try {
			const prepared = await prepareFile(file);
			if (runId !== activeRunId) return;
			if (prepared.kind === 'image') {
				say(
					`${file.name} could not be read as text (it may have no readable text, exceed 5 MB, or use an unsupported image format).`,
					'error',
				);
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
			await scanAndReview(prepared.file, current, runId);
		} catch (error) {
			if (runId !== activeRunId) return;
			say(`${file.name} could not be processed: ${error instanceof Error ? error.message : String(error)}`, 'error');
		} finally {
			if (runId === activeRunId) {
				if (phase === 'working') phase = 'idle';
				progress = '';
				progressPercent = null;
				scanAbort = null;
			}
		}
	}

	function restore(prepared: PreparedFile): void {
		if (!vaultOn) {
			say('Restoring needs the identity vault, and cross-session memory is off.', 'error');
			return;
		}
		if (prepared.convertedFrom || prepared.officeRewrite || prepared.imageOcr) {
			say('Restore works on sanitized text files (.txt, .md, .csv, .json), not Office, PDF, or image files.', 'error');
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

	async function scanAndReview(prepared: PreparedFile, current: Settings, runId: number): Promise<void> {
		scanAbort = new AbortController();
		const scanned = await scanDocument(
			{ segments: prepared.segments, format: prepared.format },
			{
				detect: createRuntimeDetect(() => get(settings) ?? current),
				settings: current,
				signal: scanAbort.signal,
				onProgress: ({ completedWindows, totalWindows }) => {
					if (runId !== activeRunId) return;
					if (totalWindows > 1) {
						const part = Math.min(totalWindows, completedWindows + 1);
						progress = `Scanning ${prepared.name} (part ${part} of ${totalWindows})`;
						progressPercent = Math.min(100, Math.max(8, Math.round((completedWindows / totalWindows) * 100)));
					} else {
						progress = `Scanning ${prepared.name}`;
						progressPercent = null;
					}
				},
			},
		);

		if (runId !== activeRunId || scanned.status === 'canceled') {
			say('Scan canceled.');
			return;
		}
		if (scanned.status === 'error') {
			// A scan that failed is not a clean scan: no review is offered.
			say(`${prepared.name} could not be scanned, so it was not reviewed. Choose the file again to retry.`, 'error');
			return;
		}
		if (!reviewHost) return;

		const reviewSpans = alignSpansToOcrWords(prepared, scanned.spans);

		const context = () => ({
			...(vaultOn ? { vault: get(vaultData) } : {}),
			defaultMode: current.defaultReplacementMode,
			entityMap: saver.entityMap(),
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
				...(prepared.convertedFrom ? { convertedFrom: prepared.convertedFrom } : {}),
				...(prepared.officeRewrite ? { rewrittenInPlace: prepared.officeRewrite.sourceFormat } : {}),
				...(prepared.imageOcr ? { imageOcr: true } : {}),
				nerParticipated: scanned.nerParticipated,
				segments: prepared.segments,
				spans: reviewSpans,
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
				// The vault is saved before the file is, and the file is rebuilt on
				// the vault as storage holds it at that moment; see the saver.
				onConfirm: (spans) => {
					void saver.confirm(prepared, spans, current);
				},
				onUploadOriginal: () => closeReview(),
				onCancel: () => closeReview(),
			},
			{ confirm: 'Download sanitized file', original: null, cancel: 'Close' },
		);
		saver.attach(review);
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
			result to disk, then attach it wherever you like. A <code>.docx</code>, <code>.xlsx</code> or text-layer
			<code>.pdf</code> is converted to text first (<code>.md</code> or <code>.csv</code>); formatting, images and
			metadata are not kept. The file is read and scanned on this device and is not uploaded anywhere. Works for any
			site, including pages where in-page upload review cannot see the file picker.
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
				accept={mode === 'restore' ? '.txt,.md,.csv,.json' : '.txt,.md,.csv,.json,.docx,.xlsx,.pdf,.png,.jpg,.jpeg,.webp,.bmp'}
				hidden
				onchange={onPicked}
			/>
		</div>

		{#if phase === 'working'}
			<div class="progress-wrap" role="status">
				<div class="progress-row">
					<span>{progress}…</span>
					<button type="button" class="link" onclick={cancelScan}>Cancel</button>
				</div>
				<div class="progress-track" aria-hidden="true">
					<div
						class={['progress-bar', progressPercent === null && 'indeterminate']}
						style={progressPercent !== null ? `width: ${progressPercent}%` : undefined}
					></div>
				</div>
			</div>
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
	.progress-wrap { margin: 10px 0 0; font-size: 13px; }
	.progress-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
	.progress-track { height: 4px; border-radius: 999px; background: rgb(148 163 184 / 24%); overflow: hidden; }
	.progress-bar { height: 100%; border-radius: 999px; background: var(--color-accent); transition: width 180ms ease-out; }
	.progress-bar.indeterminate { width: 35%; animation: pg-sanitizer-progress 1.2s ease-in-out infinite; }
	@keyframes pg-sanitizer-progress {
		0% { transform: translateX(-110%); }
		100% { transform: translateX(320%); }
	}
	.link { border: 0; background: transparent; color: var(--color-accent); font-size: 12px; cursor: pointer; }
	.review { display: none; margin-top: 12px; border: var(--border-hairline); border-radius: var(--radius-md); overflow: hidden; }
	.review.open { display: block; }
</style>
