import { renderSummary, siteStatus, type CheckStatus, type SiteReport } from '../../e2e/live/signed-in/report';

const report = (...statuses: CheckStatus[]): SiteReport => ({
  site: 'x',
  label: 'Example',
  checks: statuses.map((status, index) => ({ name: `check ${index}`, status, ms: 1 })),
});

describe('signed-in site report', () => {
  it.each<[CheckStatus, CheckStatus[]]>([
    ['passed', ['passed', 'passed']],
    ['failed', ['passed', 'failed', 'blocked']],
    ['blocked', ['blocked', 'skipped']],
    ['skipped', ['passed', 'skipped']],
    ['skipped', []],
  ])('is %s for %j', (expected, statuses) => {
    expect(siteStatus(report(...statuses))).toBe(expected);
  });

  it('keeps blocked sites apart from failures in the summary', () => {
    const summary = renderSummary([report('passed'), report('failed'), report('blocked', 'skipped')]);
    expect(summary).toContain('Sites: 1 passed, 1 failed, 1 blocked, 0 not run');
    expect(summary).toContain('blocked by site');
  });
});
