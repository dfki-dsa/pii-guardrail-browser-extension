import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium, type BrowserContext, type Page, type Worker } from '@playwright/test';
import { configureExtension } from '../harness';
import type { Settings } from '../../../src/shared/message-types';

export interface SignedInBrowser {
  context: BrowserContext;
  page: Page;
  configure(settings: Partial<Settings>): Promise<void>;
  /** What the popup would say about the page in front: is the site's own message box still recognised? */
  composerMatch(): Promise<string | null>;
  close(): Promise<void>;
}

/**
 * The installed Chrome on the dedicated test profile, with the built extension.
 *
 * - The extension is loaded over DevTools at every start: branded Chrome
 *   ignores `--load-extension`, and does not keep one loaded this way.
 * - Playwright's mock keychain is switched off. Cookies written by the plain
 *   Chrome used for signing in could not be read with it, and every site
 *   would look signed out.
 * - Nothing here hides that the browser is automated. A site that refuses it
 *   is reported as blocked.
 */
export async function launchSignedInBrowser(options: {
  profileDir: string;
  buildDir: string;
  headless: boolean;
}): Promise<SignedInBrowser> {
  await mkdir(options.profileDir, { recursive: true, mode: 0o700 });
  const context = await chromium.launchPersistentContext(options.profileDir, {
    channel: 'chrome',
    headless: options.headless,
    viewport: { width: 1440, height: 960 },
    timeout: 30_000,
    ignoreDefaultArgs: ['--disable-extensions', '--use-mock-keychain', '--password-store=basic'],
    args: ['--enable-unsafe-extension-debugging'],
  }).catch((error: Error) => {
    throw new Error(
      `Chrome did not start on the test profile. Close the sign-in window if it is still open. (${error.message.split('\n')[0]})`,
    );
  });
  try {
    const browser = context.browser();
    if (!browser) throw new Error('No browser connection to load the extension through');
    const client = await browser.newBrowserCDPSession();
    const load = client.send as unknown as (
      method: string,
      params: Record<string, unknown>,
    ) => Promise<{ id: string }>;
    const { id } = await load.call(client, 'Extensions.loadUnpacked', { path: options.buildDir });
    const own = (worker: Worker) => worker.url().startsWith(`chrome-extension://${id}/`);
    const page = context.pages()[0] ?? (await context.newPage());
    const running = () => context.serviceWorkers().find(own);
    for (let i = 0; i < 20 && !running(); i += 1) await page.waitForTimeout(100);
    if (!running()) {
      // On a profile that had the extension before, the worker may stay
      // asleep until something needs it. One of its own pages does.
      const { options_ui: optionsUi, options_page: optionsPage } = JSON.parse(
        await readFile(path.join(options.buildDir, 'manifest.json'), 'utf8'),
      );
      const waker = await context.newPage();
      await waker.goto(`chrome-extension://${id}/${optionsUi?.page ?? optionsPage}`);
      for (let i = 0; i < 100 && !running(); i += 1) await waker.waitForTimeout(100);
      await waker.close();
    }
    const worker = running();
    if (!worker) throw new Error('The extension did not start');
    return {
      context,
      page,
      configure: (settings) => configureExtension(worker, settings),
      composerMatch: () =>
        worker.evaluate(async (url) => {
          const tabs = await chrome.tabs.query({});
          const tab = tabs.find((candidate) => candidate.url === url) ?? tabs.find((candidate) => candidate.active);
          if (!tab?.id) return null;
          const answer = await chrome.tabs.sendMessage(tab.id, { type: 'GET_PAGE_PROTECTION_STATE' });
          return (answer?.payload?.composerMatch ?? null) as string | null;
        }, page.url()),
      close: () => context.close(),
    };
  } catch (error) {
    await context.close().catch(() => undefined);
    throw error;
  }
}
