import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { clickExtensionShadowControl } from './closed-shadow-control';
import { ExtensionHarness } from './harness';
import { buildZip, wordDocument } from '../../tests/shared/file-formats/office-fixtures';

/**
 * Document upload guard against the built extension in real Chromium.
 *
 * Content scripts match only the supported hosts, so each fixture page is
 * served under `https://chatgpt.com/` by request interception. Nothing here
 * talks to the real site. The fixtures stand for wiring patterns, not for any
 * site's markup: what the real upload controls look like is the Phase 0 spike
 * of ADR-0003.
 *
 * The assertion that matters, per pattern: the page sees exactly one file,
 * exactly once, its bytes are the sanitized bytes, and a sentinel planted in
 * the original never appears in anything the page read.
 */

const ORIGIN = 'https://chatgpt.com';
const SENTINEL = 'sentinel.person@example.com';

interface SeenFile {
  via: string;
  name: string;
  text: string;
}

interface FixtureWindow {
  __seen: SeenFile[];
  __drops: number;
  /** `type:inputId` for every `input`/`change` a file input fired with files in it. */
  __targets: string[];
}

/** Records every File any page listener is ever handed, by any route. */
const RECORDER = `
  window.__seen = [];
  window.__drops = 0;
  async function record(via, files) {
    for (const file of Array.from(files || [])) {
      window.__seen.push({ via, name: file.name, text: await file.text() });
    }
  }
  for (const type of ['input', 'change']) {
    document.addEventListener(type, (event) => {
      const input = event.target;
      if (input instanceof HTMLInputElement && input.type === 'file') {
        const files = Array.from(input.files || []);
        void record(type, files);
        if (type === 'change' && window.__showNames) {
          for (const file of files) {
            const chip = document.createElement('div');
            chip.className = 'chip';
            chip.textContent = file.name;
            document.getElementById('chips').appendChild(chip);
          }
        }
      }
    });
  }
  document.addEventListener('paste', (event) => void record('paste', event.clipboardData && event.clipboardData.files));
`;

function fixture(body: string, script = ''): string {
  return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Upload fixture</title></head>
  <body>
    <main>
      <form onsubmit="return false">
        <div id="prompt-textarea" contenteditable="true" role="textbox" style="width:400px;min-height:60px;border:1px solid #999"></div>
        ${body}
        <div id="chips"></div>
      </form>
    </main>
    <script>${RECORDER}${script}</script>
  </body>
</html>`;
}

type HarnessSettings = Parameters<ExtensionHarness['configure']>[0];

async function withExtension(
  run: (harness: ExtensionHarness) => Promise<void>,
  settings: HarnessSettings = {},
): Promise<void> {
  const buildDir = path.resolve('dist');
  await access(path.join(buildDir, 'manifest.json'));
  const harness = await ExtensionHarness.launch({
    buildDir,
    headless: true,
    viewport: { width: 1200, height: 800 },
    locale: 'en-US',
    timezoneId: 'Europe/Berlin',
    deepDiagnostics: false,
    recordTrace: false,
  });
  try {
    // Pattern detection only: no model assets are needed, and an e-mail
    // address is found by a recognizer.
    await harness.configure({ nerProvider: 'off', enabled: true, fileUploadGuardEnabled: true, ...settings });
    await run(harness);
  } finally {
    await harness.close();
  }
}

const PICKER_CHIP = '#pg-page-status-chip-host [data-reason="file-picker-not-reviewed"]';

/**
 * Wait until the guard is holding uploads. It lets them through until the
 * content script has finished starting, so uploading too early would hand the
 * page the original — by design, and fatal to these assertions.
 *
 * There is no timer here. The page posts the same notification the main-world
 * observer posts for an unreviewable file picker, and the content script shows
 * that chip reason only once the guard is active: the chip appearing is the
 * guard saying it is ready. The chip is part of the fixture from then on,
 * which is why the one test that asserts on it does not use this.
 */
async function waitForGuardReady(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.postMessage({ source: 'pg-file-picker-observe', kind: 'UNREVIEWABLE_FILE_PICKER' }, '*');
  });
  await page.locator(PICKER_CHIP).waitFor({ state: 'attached', timeout: 20_000 });
}

async function withFixture(
  html: string,
  run: (page: Page, harness: ExtensionHarness) => Promise<void>,
  options: { awaitGuard?: boolean; settings?: HarnessSettings } = {},
): Promise<void> {
  await withExtension(async (harness) => {
    await harness.context.route(`${ORIGIN}/**`, (route) =>
      route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html }),
    );
    await harness.page.goto(`${ORIGIN}/`);
    if (options.awaitGuard !== false) await waitForGuardReady(harness.page);
    await run(harness.page, harness);
  }, options.settings);
}

function seen(page: Page): Promise<SeenFile[]> {
  return page.evaluate(() => (window as unknown as FixtureWindow).__seen);
}

async function approveReview(page: Page): Promise<void> {
  await page.waitForSelector('#pg-file-review-host', { state: 'attached', timeout: 20_000 });
  await clickExtensionShadowControl(page, '#pg-file-review-host', { id: 'pg-file-confirm-btn' });
  await page.waitForSelector('#pg-file-review-host', { state: 'detached', timeout: 10_000 });
}

test('attached file input: the page receives the sanitized file exactly once and never the sentinel', async () => {
  const html = fixture('<input id="upload" type="file" multiple>', 'window.__showNames = true;');

  await withFixture(html, async (page) => {
    await page.setInputFiles('#upload', {
      name: 'contacts.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(`name,email\nSynthetic Person,${SENTINEL}\n`, 'utf8'),
    });
    await approveReview(page);
    await expect.poll(async () => (await seen(page)).filter((file) => file.via === 'change').length).toBe(1);

    await page.setInputFiles('#upload', {
      name: 'export.json',
      mimeType: 'application/json',
      buffer: Buffer.from(`{\n  "contact": "${SENTINEL}",\n  "id": 7\n}\n`, 'utf8'),
    });
    await approveReview(page);
    await expect.poll(async () => (await seen(page)).filter((file) => file.via === 'change').length).toBe(2);

    // Give a double attach time to show itself before counting.
    await page.waitForTimeout(3500);
    const everything = await seen(page);
    const changes = everything.filter((file) => file.via === 'change');

    expect(changes.map((file) => file.name)).toEqual(['contacts.csv', 'export.json']);
    expect(changes[0].text).toBe('name,email\nSynthetic Person,[EMAIL_1]\n');
    expect(changes[1].text).toBe('{\n  "contact": "[EMAIL_1]",\n  "id": 7\n}\n');
    // Not once, by any route the page listens on.
    expect(JSON.stringify(everything)).not.toContain(SENTINEL);
    expect(await page.locator('.chip').allTextContents()).toEqual(['contacts.csv', 'export.json']);
  });
});

test('a Word document with media: the page receives the converted Markdown with the sentinel replaced, and never the .docx', async () => {
  const html = fixture('<input id="upload" type="file" multiple>', 'window.__showNames = true;');
  // A real, deflated package with embedded media triggers Phase 2a text export via DecompressionStream.
  const docx = buildZip([
    { name: '[Content_Types].xml', data: '<Types/>', method: 8 },
    { name: 'word/media/image1.png', data: 'PNG', method: 0 },
    {
      name: 'word/document.xml',
      data: wordDocument(`<w:p><w:r><w:t>Contact: </w:t></w:r><w:r><w:t>${SENTINEL}</w:t></w:r></w:p>`),
      method: 8,
    },
  ]);

  await withFixture(html, async (page) => {
    await page.setInputFiles('#upload', {
      name: 'report.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      buffer: Buffer.from(docx),
    });
    await approveReview(page);
    await expect.poll(async () => (await seen(page)).filter((file) => file.via === 'change').length).toBe(1);

    // Give a double attach time to show itself before counting.
    await page.waitForTimeout(3500);
    const everything = await seen(page);
    const changes = everything.filter((file) => file.via === 'change');

    expect(changes.map((file) => file.name)).toEqual(['report.md']);
    expect(changes[0].text).toBe('Contact: [EMAIL_1]\n');
    // Neither the sentinel nor the package itself reached the page by any route.
    expect(JSON.stringify(everything)).not.toContain(SENTINEL);
    expect(everything.some((file) => file.name.endsWith('.docx') || file.text.startsWith('PK'))).toBe(false);
    expect(await page.locator('.chip').allTextContents()).toEqual(['report.md']);
  });
});

test('an allowlisted Word document: rewritten in place as .docx with the sentinel replaced and metadata stripped', async () => {
  const html = fixture('<input id="upload" type="file" multiple>', 'window.__showNames = true;');
  const docx = buildZip([
    { name: '[Content_Types].xml', data: '<Types/>', method: 8 },
    {
      name: 'docProps/core.xml',
      data: '<cp:coreProperties><dc:creator>SecretAuthor</dc:creator></cp:coreProperties>',
      method: 8,
    },
    {
      name: 'word/document.xml',
      data: wordDocument(`<w:p><w:r><w:t>Contact: </w:t></w:r><w:r><w:t>${SENTINEL}</w:t></w:r></w:p>`),
      method: 8,
    },
  ]);

  await withFixture(html, async (page) => {
    await page.setInputFiles('#upload', {
      name: 'letter.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      buffer: Buffer.from(docx),
    });
    await approveReview(page);
    await expect.poll(async () => (await seen(page)).filter((file) => file.via === 'change').length).toBe(1);

    await page.waitForTimeout(3500);
    const everything = await seen(page);
    const changes = everything.filter((file) => file.via === 'change');

    expect(changes.map((file) => file.name)).toEqual(['letter.docx']);
    expect(changes[0].text.startsWith('PK')).toBe(true);
    expect(changes[0].text).toContain('[EMAIL_1]');
    expect(JSON.stringify(everything)).not.toContain(SENTINEL);
    expect(JSON.stringify(everything)).not.toContain('SecretAuthor');
    expect(await page.locator('.chip').allTextContents()).toEqual(['letter.docx']);
  });
});

/** Build a minimal, valid single-page PDF 1.4 containing one line of Helvetica text. */
function buildSimplePdf(text: string): Uint8Array {
  const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(pdf.length);
    pdf += obj;
  }
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

test('a PDF document: the page receives the converted Markdown with the sentinel replaced, and never the .pdf', async () => {
  const html = fixture('<input id="upload" type="file" multiple>', 'window.__showNames = true;');
  // A real PDF, so the extension's offscreen PDF.js worker path runs end-to-end in Chromium.
  const pdf = buildSimplePdf(`Contact: ${SENTINEL}`);

  await withFixture(html, async (page) => {
    await page.setInputFiles('#upload', {
      name: 'invoice.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from(pdf),
    });
    await approveReview(page);
    await expect.poll(async () => (await seen(page)).filter((file) => file.via === 'change').length).toBe(1);

    await page.waitForTimeout(3500);
    const everything = await seen(page);
    const changes = everything.filter((file) => file.via === 'change');

    expect(changes.map((file) => file.name)).toEqual(['invoice.md']);
    expect(changes[0].text).toBe('Contact: [EMAIL_1]\n');
    expect(JSON.stringify(everything)).not.toContain(SENTINEL);
    expect(everything.some((file) => file.name.endsWith('.pdf') || file.text.startsWith('%PDF'))).toBe(false);
    expect(await page.locator('.chip').allTextContents()).toEqual(['invoice.md']);
  });
});

test('protection switched on after the page loaded: files are held and sanitized without a reload', async () => {
  const html = fixture('<input id="upload" type="file" multiple>', 'window.__showNames = true;');

  await withFixture(
    html,
    async (page, harness) => {
      // The page loaded with master protection off and document review on.
      // Nothing is held: this file reaches the page as it is, which is also
      // the proof that the page really did start out unprotected.
      await page.setInputFiles('#upload', {
        name: 'before.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from('name,city\nSynthetic Person,Nowhere\n', 'utf8'),
      });
      await expect.poll(async () => (await seen(page)).filter((file) => file.via === 'change').length).toBe(1);
      await expect(page.locator('#pg-file-review-host')).toHaveCount(0);

      // Master protection goes on through storage, the way the popup and the
      // options page write it. The page is not reloaded.
      await harness.configure({ enabled: true });
      await waitForGuardReady(page);

      await page.setInputFiles('#upload', {
        name: 'contacts.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(`name,email\nSynthetic Person,${SENTINEL}\n`, 'utf8'),
      });
      await approveReview(page);
      await expect.poll(async () => (await seen(page)).filter((file) => file.via === 'change').length).toBe(2);

      // Give a double attach time to show itself before counting.
      await page.waitForTimeout(3500);
      const everything = await seen(page);
      const changes = everything.filter((file) => file.via === 'change');

      // `__seen` starts empty on every load, so the first entry still being
      // here is the proof that the page was never reloaded in between.
      expect(changes.map((file) => file.name)).toEqual(['before.csv', 'contacts.csv']);
      expect(changes[1].text).toBe('name,email\nSynthetic Person,[EMAIL_1]\n');
      expect(JSON.stringify(everything)).not.toContain(SENTINEL);
    },
    // The guard cannot be ready yet: protection is off.
    { awaitGuard: false, settings: { enabled: false, fileUploadGuardEnabled: true } },
  );
});

test('detached file input: the page is warned that the picker cannot be reviewed', async () => {
  const html = fixture(
    '<button id="detached" type="button">Attach</button>',
    `
    document.getElementById('detached').addEventListener('click', () => {
      const input = document.createElement('input');
      input.type = 'file';
      input.click();
    });
    `,
  );

  await withFixture(
    html,
    async (page) => {
      await expect(page.locator(PICKER_CHIP)).toHaveCount(0);

      await Promise.all([page.waitForEvent('filechooser'), page.click('#detached')]);

      // Whether the click lands before or after the guard has started, the
      // warning is shown once it has.
      const chip = page.locator(PICKER_CHIP);
      await expect(chip).toBeAttached({ timeout: 20_000 });
      await expect(chip).toContainText('File not reviewed');
    },
    // The readiness probe raises this same chip, so it is not used here.
    { awaitGuard: false },
  );
});

test('a drop the page swallows: reported as unconfirmed with a saved copy on offer, and no second upload', async () => {
  // The drop zone calls preventDefault() and ignores the files, and the page
  // never shows an attached file's name — so nothing on the page can confirm
  // that the hand-back through the file input worked.
  const html = fixture(
    '<div id="zone" style="width:400px;height:120px;border:2px dashed #999">Drop files here</div><input id="upload" type="file">',
    `
    document.getElementById('zone').addEventListener('drop', (event) => {
      event.preventDefault();
      window.__drops += 1;
    });
    `,
  );

  await withFixture(html, async (page) => {
    await page.evaluate((csv) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([csv], 'contacts.csv', { type: 'text/csv' }));
      document.getElementById('zone')!.dispatchEvent(
        new DragEvent('drop', { bubbles: true, cancelable: true, composed: true, dataTransfer: transfer }),
      );
    }, `name,email\nSynthetic Person,${SENTINEL}\n`);

    await approveReview(page);

    // The confirmation window is 2.5 s; the notice follows it.
    await page.waitForSelector('#pg-file-guard-notice-host', { state: 'attached', timeout: 15_000 });
    await page.waitForTimeout(3000);

    const everything = await seen(page);
    const changes = everything.filter((file) => file.via === 'change');
    // Exactly one hand-back. A second route tried after the first would show up here.
    expect(changes).toHaveLength(1);
    expect(changes[0].text).toBe('name,email\nSynthetic Person,[EMAIL_1]\n');
    expect(JSON.stringify(everything)).not.toContain(SENTINEL);
    // The held drop never reached the page's own drop handler.
    expect(await page.evaluate(() => (window as unknown as FixtureWindow).__drops)).toBe(0);

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      clickExtensionShadowControl(page, '#pg-file-guard-notice-host', { id: 'pg-file-notice-action-btn' }),
    ]);
    expect(download.suggestedFilename()).toBe('contacts.csv');
    const saved = await readFile((await download.path())!, 'utf8');
    expect(saved).toBe('name,email\nSynthetic Person,[EMAIL_1]\n');
  });
});

test('a drop on a separate file pane: the sanitized file goes to the pane’s input and never to the chat’s', async () => {
  // A page with two places that take files: the chat's message box with its
  // own input, and beside it an <aside> — a project or knowledge pane — with
  // another. The adapter's hint names the chat's input; where the drop
  // landed has to win over it.
  const html = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Upload fixture</title></head>
  <body>
    <main>
      <form onsubmit="return false">
        <div id="prompt-textarea" contenteditable="true" role="textbox" style="width:400px;min-height:60px;border:1px solid #999"></div>
        <input id="chat-upload" type="file">
        <div id="chips"></div>
      </form>
    </main>
    <aside style="width:400px;margin-top:24px">
      <div id="pane-zone" style="height:120px;border:2px dashed #999">Project files</div>
      <input id="pane-upload" type="file">
    </aside>
    <script>${RECORDER}
      window.__targets = [];
      for (const type of ['input', 'change']) {
        document.addEventListener(type, (event) => {
          const input = event.target;
          if (input instanceof HTMLInputElement && input.type === 'file' && input.files.length > 0) {
            window.__targets.push(type + ':' + input.id);
          }
        });
      }
      document.getElementById('pane-zone').addEventListener('drop', (event) => {
        event.preventDefault();
        window.__drops += 1;
      });
    </script>
  </body>
</html>`;

  await withFixture(html, async (page) => {
    await page.evaluate((csv) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([csv], 'contacts.csv', { type: 'text/csv' }));
      document.getElementById('pane-zone')!.dispatchEvent(
        new DragEvent('drop', { bubbles: true, cancelable: true, composed: true, dataTransfer: transfer }),
      );
    }, `name,email\nSynthetic Person,${SENTINEL}\n`);

    await approveReview(page);
    const targets = (): Promise<string[]> => page.evaluate(() => (window as unknown as FixtureWindow).__targets);
    await expect.poll(targets).toContain('change:pane-upload');

    // Give a second hand-back, or one to the other input, time to show itself.
    await page.waitForTimeout(3500);

    // One hand-back, through the pane's input.
    expect(await targets()).toEqual(['input:pane-upload', 'change:pane-upload']);
    const held = await page.evaluate(() => ({
      pane: (document.getElementById('pane-upload') as HTMLInputElement).files!.length,
      chat: (document.getElementById('chat-upload') as HTMLInputElement).files!.length,
    }));
    expect(held).toEqual({ pane: 1, chat: 0 });

    const everything = await seen(page);
    const changes = everything.filter((file) => file.via === 'change');
    expect(changes).toHaveLength(1);
    expect(changes[0].text).toBe('name,email\nSynthetic Person,[EMAIL_1]\n');
    expect(JSON.stringify(everything)).not.toContain(SENTINEL);
    // The held drop never reached the page's own drop handler.
    expect(await page.evaluate(() => (window as unknown as FixtureWindow).__drops)).toBe(0);
  });
});

test('standalone sanitizer on the options page: sanitize, save, then restore back to the original', async () => {
  const original = `{\n  "contact": "${SENTINEL}",\n  "note": "write to ${SENTINEL} today",\n  "id": 7\n}\n`;
  const sanitizedExpected = '{\n  "contact": "[EMAIL_1]",\n  "note": "write to [EMAIL_1] today",\n  "id": 7\n}\n';

  await withExtension(async (harness) => {
    const page = harness.page;
    await page.goto(`chrome-extension://${harness.extensionId}/options/options.html#sanitize`);
    // The settings have reached the page once the experimental toggle shows
    // what was configured; the sanitizer refuses files before that.
    await page.locator('#experimental-files [role="switch"][aria-checked="true"]').waitFor({ timeout: 20_000 });
    const card = page.locator('#sanitize');
    await expect(card).toBeVisible();

    // --- Replace personal data ---
    await page.setInputFiles('#pg-sanitizer-file', {
      name: 'export.json',
      mimeType: 'application/json',
      buffer: Buffer.from(original, 'utf8'),
    });
    const confirm = card.locator('#pg-file-confirm-btn');
    await expect(confirm).toBeVisible({ timeout: 20_000 });
    await expect(confirm).toHaveText('Download sanitized file');
    await expect(card.locator('.pgfr-value')).toHaveText([SENTINEL]);
    await expect(card.locator('.pgfr-times')).toHaveText(['× 2']);
    // The sanitizer has nowhere to upload an original to.
    await expect(card.locator('#pg-file-original-btn')).toHaveCount(0);

    const [sanitizedDownload] = await Promise.all([page.waitForEvent('download'), confirm.click()]);
    expect(sanitizedDownload.suggestedFilename()).toBe('export.json');
    const sanitized = await readFile((await sanitizedDownload.path())!, 'utf8');
    expect(sanitized).toBe(sanitizedExpected);
    expect(sanitized).not.toContain(SENTINEL);
    await expect(card.locator('.status')).toContainText('Saved export.json with 2 items replaced.');

    // The identity went into the vault, which is what makes the way back possible.
    const vault = await harness.serviceWorker.evaluate(async () => {
      const stored = await chrome.storage.local.get('pg_identity_vault');
      return stored.pg_identity_vault as { records: Array<{ placeholder: string; originalText: string }> };
    });
    expect(vault.records.map((record) => [record.placeholder, record.originalText])).toEqual([
      ['[EMAIL_1]', SENTINEL],
    ]);

    // --- Restore placeholders in a file ---
    await card.locator('input[type="radio"][value="restore"]').check();
    const [restoredDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.setInputFiles('#pg-sanitizer-file', {
        name: 'export.json',
        mimeType: 'application/json',
        buffer: Buffer.from(sanitized, 'utf8'),
      }),
    ]);
    expect(restoredDownload.suggestedFilename()).toBe('export.restored.json');
    expect(await readFile((await restoredDownload.path())!, 'utf8')).toBe(original);
    await expect(card.locator('.status')).toContainText('It contains personal data again.');
  });
});
