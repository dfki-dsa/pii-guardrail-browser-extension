import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { launchSignedInBrowser, type SignedInBrowser } from './browser';
import { REAL_EDITORS_BUNDLE } from './build-real-editors';
import { checkSite } from './checks';
import { renderSummary, siteStatus } from './report';
import { SITES } from './sites';

/**
 * The signed-in checks on local copies of the sites' markup, with the editor
 * libraries the sites use. Covers the sites that refuse an automated browser,
 * and tests the checks themselves. It cannot notice a site changing its page.
 * Every request is answered here or dropped; nothing reaches a provider.
 * Uses the installed Chrome with a throwaway profile, and the build in dist/.
 */

type Editor = 'prosemirror' | 'lexical' | 'plain';

const COPIES: Array<{ siteId: string; fixture: string; editor: Editor }> = [
  { siteId: 'chatgpt', fixture: 'chatgpt-classic.html', editor: 'prosemirror' },
  // A plain textarea on the real site too.
  { siteId: 'chatgpt', fixture: 'chatgpt-web-mobile.html', editor: 'plain' },
  { siteId: 'claude', fixture: 'claude.html', editor: 'prosemirror' },
  { siteId: 'mistral', fixture: 'mistral.html', editor: 'prosemirror' },
  { siteId: 'copilot', fixture: 'm365-copilot.html', editor: 'lexical' },
  { siteId: 'perplexity', fixture: 'perplexity.html', editor: 'lexical' },
  // The real site uses Quill; the live run covers it.
  { siteId: 'gemini', fixture: 'gemini.html', editor: 'plain' },
];
const STYLE =
  '<style>body{margin:0;padding:24px}[contenteditable],textarea{display:block;width:100%;box-sizing:border-box;min-height:3em;white-space:pre-wrap}</style>';

const site = (id: string) => SITES.find((candidate) => candidate.id === id)!;
const fixture = (file: string) => readFile(path.resolve('tests/fixtures/site-dom', file), 'utf8');

async function withPage(body: string, action: (browser: SignedInBrowser) => Promise<void>): Promise<void> {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), 'pg-signed-in-test-'));
  try {
    const browser = await launchSignedInBrowser({ profileDir, buildDir: path.resolve('dist'), headless: true });
    try {
      await browser.context.route('**/*', (route) =>
        route.request().isNavigationRequest() && route.request().url().startsWith('https://')
          ? route.fulfill({
              contentType: 'text/html; charset=utf-8',
              body: `<!doctype html><html><head><title>copy</title>${STYLE}</head><body>${body}</body></html>`,
            })
          : route.abort(),
      );
      await action(browser);
    } finally {
      await browser.close();
    }
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
}

for (const copy of COPIES) {
  for (const mode of copy.editor === 'lexical' ? ['rich', 'plain'] : ['']) {
    test(`all checks pass on ${copy.fixture} (${copy.editor}${mode && ` ${mode}`})`, async () => {
      const script = copy.editor === 'plain' ? '' : await readFile(REAL_EDITORS_BUNDLE, 'utf8');
      const body = `${await fixture(copy.fixture)}<script>window.pgLexicalMode='${mode}'</script><script>${script.replace(/<\/script/gi, '<\\/script')}</script>`;
      await withPage(body, async (browser) => {
        const report = await checkSite(browser, site(copy.siteId), 'local', { scanTimeout: 8_000 });
        if (copy.editor !== 'plain') {
          expect(await browser.page.evaluate(() => (window as { pgRealEditor?: string }).pgRealEditor)).toBe(copy.editor);
        }
        expect(siteStatus(report), renderSummary([report])).toBe('passed');
      });
    });
  }
}

test('a sign-in wall is reported as blocked, not as an extension failure', async () => {
  await withPage('<main><h1>Sign in to continue</h1></main>', async (browser) => {
    const report = await checkSite(browser, site('perplexity'), 'local', { openTimeout: 3_000 });
    expect(siteStatus(report)).toBe('blocked');
    expect(report.checks.slice(1).every((check) => check.status === 'skipped')).toBe(true);
  });
});

test('a message box the extension no longer recognises fails', async () => {
  const markup = '<main><form><textarea aria-label="Something new"></textarea><button>Send</button></form></main>';
  await withPage(markup, async (browser) => {
    const report = await checkSite(browser, site('perplexity'), 'local');
    const recognised = report.checks.find((check) => check.name.includes('recognised'));
    expect(recognised?.status, renderSummary([report])).toBe('failed');
    expect(siteStatus(report)).toBe('failed');
  });
});

test('a message box that loses blank lines fails', async () => {
  const dropBlankLines =
    "<script>document.querySelector('textarea').addEventListener('input', (event) => { event.target.value = event.target.value.replace(/\\n{2,}/g, '\\n'); });</script>";
  await withPage(`${await fixture('chatgpt-web-mobile.html')}${dropBlankLines}`, async (browser) => {
    const report = await checkSite(browser, site('chatgpt'), 'local', { scanTimeout: 8_000 });
    const failed = report.checks.filter((check) => check.status === 'failed').map((check) => check.name);
    expect(failed, renderSummary([report])).toEqual([
      'a paste of several lines lands at the cursor, lines intact',
      'auto-mode replaces, Undo restores several paragraphs once',
    ]);
  });
});

test('an extension that does nothing fails', async () => {
  await withPage(await fixture('perplexity.html'), async (browser) => {
    await browser.configure({ enabled: false });
    const off: SignedInBrowser = { ...browser, configure: async () => undefined };
    const report = await checkSite(off, site('perplexity'), 'local', { scanTimeout: 3_000 });
    expect(report.checks[1].status, renderSummary([report])).toBe('failed');
  });
});
