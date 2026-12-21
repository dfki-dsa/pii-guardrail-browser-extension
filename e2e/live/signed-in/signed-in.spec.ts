import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { launchSignedInBrowser } from './browser';
import { checkSite } from './checks';
import { renderSummary, siteStatus, type SiteReport } from './report';
import { SITES } from './sites';

test('signed-in sites', async () => {
  const wanted = (process.env.PG_SIGNED_IN_SITES ?? '').split(',').filter(Boolean);
  const sites = SITES.filter((site) => wanted.length === 0 || wanted.includes(site.id));
  const startedAt = new Date();
  const runId = startedAt.getTime().toString(36);
  const outputDir = path.resolve('.artifacts', 'live-e2e', `signed-in-${startedAt.toISOString().replace(/[:.]/g, '-')}-${process.pid}`);
  await mkdir(outputDir, { recursive: true });

  const browser = await launchSignedInBrowser({
    profileDir: process.env.PG_SIGNED_IN_PROFILE!,
    buildDir: path.resolve('dist'),
    headless: false,
  });
  const reports: SiteReport[] = [];
  try {
    for (const site of sites) {
      const report = await checkSite(browser, site, runId);
      reports.push(report);
      console.log(`${site.label}: ${siteStatus(report)}`);
      // Signed-in pages can show account names, so screenshots are opt-in.
      if (process.env.PG_SIGNED_IN_SCREENSHOTS === '1' && siteStatus(report) !== 'passed') {
        await browser.page.screenshot({ path: path.join(outputDir, `${site.id}.png`) }).catch(() => undefined);
      }
    }
  } finally {
    await browser.close();
    const reportPath = path.join(outputDir, 'report.json');
    await writeFile(
      reportPath,
      `${JSON.stringify({ startedAt, endedAt: new Date(), sites: reports }, null, 2)}\n`,
      'utf8',
    );
    console.log(`\n${renderSummary(reports)}\n\nReport: ${reportPath}`);
  }
  expect(reports.every((report) => siteStatus(report) === 'passed'), 'Every site must pass').toBe(true);
});
