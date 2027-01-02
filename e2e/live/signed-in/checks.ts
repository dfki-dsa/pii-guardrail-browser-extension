import type { Locator, Page } from '@playwright/test';
import { clickExtensionShadowControl } from '../closed-shadow-control';
import { discoverComposer } from '../composer';
import type { SignedInBrowser } from './browser';
import { messageLines } from './message-lines';
import type { CheckResult, SiteReport } from './report';
import type { Site } from './sites';

/**
 * Everything that can be checked in a site's own message box without sending
 * a message. Values are synthetic. A site may save the draft on its servers.
 */

const REVIEW = '#pg-review-overlay-host';
const NOTICE = '#pg-auto-mode-toast-host';
const TOKEN = /\[EMAIL_\d+\]/g;
const WALL =
  /captcha|verify (?:that )?you are (?:a )?human|verification required|(?:log|sign) in to continue|just a moment|performing security verification/i;

class SiteBlocked extends Error {}

const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();
const count = (text: string, part: string): number => text.split(part).length - 1;
const tokens = (text: string): number => (text.match(TOKEN) ?? []).length;

function expectThat(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

async function until(probe: () => Promise<boolean>, message: string, timeout = 10_000): Promise<void> {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await probe()) return;
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Why the site itself is in the way, or null. */
async function wall(page: Page): Promise<string | null> {
  return page.evaluate((pattern) => {
    const centre = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
    const dialog = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog')).some(
      (element) => {
        const rect = element.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;
        return element.matches(':modal') || element.getAttribute('aria-modal') === 'true' || element.contains(centre);
      },
    );
    if (dialog) return 'a dialog covers the page';
    if (new RegExp(pattern, 'i').test(`${document.title} ${document.body?.innerText ?? ''}`)) {
      return 'a sign-in or human check is shown';
    }
    return null;
  }, WALL.source);
}

class Composer {
  constructor(
    private readonly page: Page,
    readonly locator: Locator,
  ) {}

  text(): Promise<string> {
    return this.locator.evaluate((element) => {
      const html = element as HTMLTextAreaElement | HTMLElement;
      return 'value' in html ? String(html.value) : html.innerText || html.textContent || '';
    });
  }

  /** Line by line, blank lines included. */
  lines(): Promise<string[]> {
    return this.locator.evaluate(messageLines);
  }

  /** Carries its own clipboard payload, so the system clipboard is never touched. */
  async paste(value: string): Promise<void> {
    await this.locator.evaluate((element, text) => {
      const data = new DataTransfer();
      data.setData('text/plain', text);
      element.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true, composed: true }),
      );
    }, value);
  }

  async clear(): Promise<void> {
    await this.locator.focus();
    await this.page.keyboard.press('ControlOrMeta+A');
    await this.page.keyboard.press('Backspace');
    // Not "is empty": some editors report their placeholder as text.
    await until(
      async () => !/@example\.invalid|\[EMAIL_|one more question/.test(await this.text()),
      'the message box could not be emptied',
    );
  }

  /** After Undo the notice stays to confirm it, for as long as the mouse is over it. */
  async dismissNotice(): Promise<void> {
    const notice = this.page.locator(NOTICE);
    if ((await notice.count()) > 0) {
      // It may fade on its own between the look and the click.
      await clickExtensionShadowControl(this.page, NOTICE, { id: 'pg-auto-close-btn' }).catch(() => undefined);
    }
    await notice.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {
      throw new Error('the previous notice did not close');
    });
  }

  async moveToEnd(): Promise<void> {
    await this.locator.focus();
    // Not select-all and arrow right: ProseMirror keeps the selection, and
    // the next key would then replace the whole message.
    await this.page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End');
  }
}

async function openSite(page: Page, site: Site, timeout: number): Promise<Composer> {
  const response = await page
    .goto(site.url, { waitUntil: 'domcontentloaded', timeout: 45_000 })
    .catch((error: Error) => {
      throw new SiteBlocked(`page did not load: ${error.message.split('\n')[0]}`);
    });
  if (response && response.status() >= 500) throw new SiteBlocked(`HTTP ${response.status()}`);

  const deadline = Date.now() + timeout;
  let handle: string | null = null;
  let steadySince = 0;
  for (;;) {
    // A page is ready once the same box has been there for a moment: sites
    // draw one early and replace it when their editor starts.
    const found = await discoverComposer(page).catch(() => null);
    const now = found
      ? await found
          .evaluate((element) => {
            const marked = element as HTMLElement & { pgLiveCheck?: string };
            marked.pgLiveCheck ??= String(Math.random());
            return marked.pgLiveCheck;
          })
          .catch(() => null)
      : null;
    if (now !== handle) {
      handle = now;
      steadySince = Date.now();
    }
    if (found && now && Date.now() - steadySince > 1_500) {
      if (site.signedOutMarker && (await page.locator(site.signedOutMarker).count()) > 0) {
        throw new SiteBlocked('not signed in');
      }
      const reason = await wall(page);
      if (!reason) return new Composer(page, found);
      if (Date.now() > deadline) throw new SiteBlocked(reason);
    } else if (Date.now() > deadline) {
      throw new SiteBlocked((await wall(page).catch(() => null)) ?? `no message box at ${new URL(page.url()).host}`);
    }
    await page.waitForTimeout(250);
  }
}

export async function checkSite(
  browser: SignedInBrowser,
  site: Site,
  runId: string,
  options: { openTimeout?: number; scanTimeout?: number } = {},
): Promise<SiteReport> {
  const { page } = browser;
  const checks: CheckResult[] = [];
  const email = (n: number) => `live-check-${runId}-${n}@example.invalid`;
  const scanTimeout = options.scanTimeout ?? 30_000;
  let composer: Composer | null = null;

  async function check(name: string, action: () => Promise<void>): Promise<boolean> {
    const started = Date.now();
    const done = (status: CheckResult['status'], detail?: string) =>
      checks.push({ name, status, ...(detail ? { detail: detail.split('\n')[0].slice(0, 200) } : {}), ms: Date.now() - started });
    try {
      await action();
      done('passed');
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof SiteBlocked) {
        done('blocked', message);
        return false;
      }
      const reason = await wall(page).catch(() => null);
      if (reason) done('blocked', `${reason}; ${message}`);
      else done('failed', message);
      return false;
    }
  }

  async function autoPaste(value: string, expectedTokens: number, raw: string): Promise<Composer> {
    const box = composer!;
    await box.dismissNotice();
    await box.clear();
    await box.paste(value);
    await until(async () => tokens(await box.text()) === expectedTokens, 'the value was not replaced automatically', scanTimeout);
    expectThat(!(await box.text()).includes(raw), 'the original value is in the message box');
    await page.locator(NOTICE).waitFor({ state: 'attached', timeout: 5_000 }).catch(() => {
      throw new Error('the notice with Undo and Review did not appear');
    });
    return box;
  }

  await browser.configure({ enabled: true, nerProvider: 'off', pasteReviewMode: 'review' });

  const scenarios: Array<[string, () => Promise<void>]> = [
    ['review holds the paste, then replaces it', async () => {
      const box = composer!;
      await box.clear();
      await box.paste(`Please write to ${email(1)} today.`);
      await page.locator(REVIEW).waitFor({ state: 'attached', timeout: scanTimeout }).catch(() => {
        throw new Error('the review did not open');
      });
      expectThat(!(await box.text()).includes(email(1)), 'the original reached the message box before the review');
      await clickExtensionShadowControl(page, REVIEW, { id: 'pg-confirm-btn' });
      await page.locator(REVIEW).waitFor({ state: 'detached', timeout: 10_000 });
      await until(async () => tokens(await box.text()) === 1, 'the replacement did not reach the message box once');
      expectThat(!(await box.text()).includes(email(1)), 'the original is in the message box');
      const words = squash(await box.text()).replace(TOKEN, '#');
      expectThat(words === 'Please write to # today.', 'the text around the replacement changed');
    }],
    ['a paste of several lines lands at the cursor, lines intact', async () => {
      const box = composer!;
      await box.clear();
      await box.locator.focus();
      await page.keyboard.type('Before after');
      for (let i = 0; i < 'after'.length; i += 1) await page.keyboard.press('ArrowLeft');
      await page.waitForTimeout(200);
      await box.paste(`Hello,\n\nwrite to ${email(7)} today.\nThanks `);
      await page.locator(REVIEW).waitFor({ state: 'attached', timeout: scanTimeout }).catch(() => {
        throw new Error('the review did not open');
      });
      await clickExtensionShadowControl(page, REVIEW, { id: 'pg-confirm-btn' });
      await page.locator(REVIEW).waitFor({ state: 'detached', timeout: 10_000 });
      await until(async () => tokens(await box.text()) === 1, 'the replacement did not reach the message box once');
      await page.waitForTimeout(200);
      const got = JSON.stringify((await box.lines()).map((line) => line.replace(TOKEN, '#')));
      const wanted = JSON.stringify(['Before Hello,', '', 'write to # today.', 'Thanks after']);
      expectThat(got === wanted, `the message box holds ${got}`);
    }],
    ["the site's own message box is recognised", async () => {
      const match = await browser.composerMatch();
      expectThat(match === 'adapter', `the extension reports "${match}": the site has probably changed`);
    }],
    ['auto-mode replaces, Undo restores several paragraphs once', async () => {
      await browser.configure({ pasteReviewMode: 'auto' });
      // Let the open page take on the changed setting.
      await page.waitForTimeout(500);
      const text = `Hello,\n\nplease write to ${email(2)} about the invoice.\n\nThanks`;
      const box = await autoPaste(text, 1, email(2));
      expectThat((await page.locator(REVIEW).count()) === 0, 'the review opened although auto-mode is on');
      await clickExtensionShadowControl(page, NOTICE, { id: 'pg-auto-undo-btn' });
      await until(async () => (await box.text()).includes(email(2)), 'Undo did not restore the original');
      await page.waitForTimeout(200);
      const restored = JSON.stringify(await box.lines());
      expectThat(restored === JSON.stringify(text.split('\n')), `Undo left the text duplicated or incomplete: ${restored}`);
    }],
    ['Review from the notice keeps one replacement', async () => {
      const box = await autoPaste(`Ask ${email(3)} for the file.`, 1, email(3));
      await clickExtensionShadowControl(page, NOTICE, { id: 'pg-auto-review-btn' });
      await page.locator(REVIEW).waitFor({ state: 'attached', timeout: 10_000 });
      await clickExtensionShadowControl(page, REVIEW, { id: 'pg-confirm-btn' });
      await page.locator(REVIEW).waitFor({ state: 'detached', timeout: 10_000 });
      await page.waitForTimeout(300);
      const words = squash(await box.text()).replace(TOKEN, '#');
      expectThat(words === 'Ask # for the file.', 'the text was not swapped in place');
    }],
    ['Review from the notice can restore the original', async () => {
      const text = `Tell ${email(6)} about it.`;
      const box = await autoPaste(text, 1, email(6));
      await clickExtensionShadowControl(page, NOTICE, { id: 'pg-auto-review-btn' });
      await page.locator(REVIEW).waitFor({ state: 'attached', timeout: 10_000 });
      await clickExtensionShadowControl(page, REVIEW, { id: 'pg-paste-original-btn' });
      await page.locator(REVIEW).waitFor({ state: 'detached', timeout: 10_000 });
      await until(async () => (await box.text()).includes(email(6)), 'the original did not come back');
      expectThat(squash(await box.text()) === text, 'the text came back duplicated or incomplete');
    }],
    ['the notice survives lists, links and further typing', async () => {
      const box = await autoPaste(`- write to ${email(4)}\n- see https://example.com/page\n`, 1, email(4));
      await box.moveToEnd();
      await page.keyboard.type(' and one more question');
      await page.waitForTimeout(1_200);
      expectThat(tokens(await box.text()) === 1, 'the replaced text is no longer in the message box');
      expectThat((await page.locator(NOTICE).count()) === 1, 'the notice disappeared');
      expectThat((await box.text()).includes('one more question'), 'typing did not reach the message box');
      await box.clear();
      await page.locator(NOTICE).waitFor({ state: 'detached', timeout: 3_000 }).catch(() => {
        throw new Error('the notice stayed after the message was deleted');
      });
    }],
    ['Undo restores only the second of two identical pastes', async () => {
      const text = `Contact ${email(5)} please. `;
      const box = await autoPaste(text, 1, email(5));
      await box.moveToEnd();
      await box.paste(text);
      await until(async () => tokens(await box.text()) === 2, 'the second paste was not replaced', scanTimeout);
      await page.waitForTimeout(300);
      await clickExtensionShadowControl(page, NOTICE, { id: 'pg-auto-undo-btn' });
      await until(async () => (await box.text()).includes(email(5)), 'Undo did not restore the second paste');
      const result = await box.text();
      expectThat(tokens(result) === 1 && count(result, email(5)) === 1, 'Undo changed the wrong number of pastes');
      expectThat(result.search(TOKEN) < result.indexOf(email(5)), 'Undo restored the first paste, not the second');
    }],
  ];

  const opened = await check('the page opens with a message box', async () => {
    composer = await openSite(page, site, options.openTimeout ?? 30_000);
  });
  let usable = opened;
  for (const [name, action] of scenarios) {
    if (!usable) {
      checks.push({ name, status: 'skipped', ms: 0 });
      continue;
    }
    if (await check(name, action)) continue;
    if (checks[checks.length - 1].status === 'blocked') {
      usable = false;
      continue;
    }
    // Start the next check clean. A reload is the last resort: repeated page
    // loads are what makes some sites ask for a human check.
    const reusable =
      (await page.locator(REVIEW).count()) === 0 &&
      (await composer!.dismissNotice().then(() => composer!.clear()).then(() => true, () => false));
    if (reusable) continue;
    composer = await openSite(page, site, options.openTimeout ?? 30_000).catch(() => null);
    usable = composer !== null;
  }
  // Leave no draft behind.
  if (usable) await composer!.clear().catch(() => undefined);
  return { site: site.id, label: site.label, checks };
}
