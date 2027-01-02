/**
 * `blocked` is the site's doing (sign-in, a dialog, a bot check): it says
 * nothing about the extension, so it is never folded into `failed`.
 * `skipped` is a check that could not start because an earlier one did not
 * leave the page in a usable state.
 */
export type CheckStatus = 'passed' | 'failed' | 'blocked' | 'skipped';

export interface CheckResult {
  name: string;
  status: CheckStatus;
  detail?: string;
  ms: number;
}

export interface SiteReport {
  site: string;
  label: string;
  checks: CheckResult[];
}

/** One word per site: an extension failure outranks a block, a block outranks a pass. */
export function siteStatus(report: SiteReport): CheckStatus {
  const statuses = report.checks.map((check) => check.status);
  if (statuses.includes('failed')) return 'failed';
  if (statuses.includes('blocked')) return 'blocked';
  if (statuses.length === 0 || statuses.includes('skipped')) return 'skipped';
  return 'passed';
}

const MARK: Record<CheckStatus, string> = {
  passed: 'pass',
  failed: 'FAIL',
  blocked: 'blocked by site',
  skipped: 'not run',
};

export function renderSummary(reports: readonly SiteReport[]): string {
  const lines: string[] = [];
  for (const report of reports) {
    lines.push(`${report.label}: ${MARK[siteStatus(report)]}`);
    for (const check of report.checks) {
      lines.push(`  ${MARK[check.status].padEnd(16)} ${check.name}${check.detail ? ` (${check.detail})` : ''}`);
    }
  }
  const count = (status: CheckStatus) => reports.filter((report) => siteStatus(report) === status).length;
  lines.push(
    '',
    `Sites: ${count('passed')} passed, ${count('failed')} failed, ${count('blocked')} blocked, ${count('skipped')} not run`,
  );
  return lines.join('\n');
}
