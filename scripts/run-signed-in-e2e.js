const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SITES = require('../e2e/live/signed-in/sites.json');
// Outside the repository: it holds the test accounts' sign-ins.
const PROFILE = process.env.PG_SIGNED_IN_PROFILE || path.join(os.homedir(), '.privacy-guardrail-test-chrome');

const USAGE = `Usage: npm run test:e2e:signed-in -- [options]

Options:
  --sign-in        Open the test Chrome so you can sign in; close it when done
  --site <name>    Check one site (repeatable): ${SITES.map((site) => site.id).join(', ')}
  --skip-build     Reuse dist/
  --screenshots    Save a screenshot of each site that did not pass (may show account names)
  --help           Show this help`;

function chromePath() {
  const candidates = {
    darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
    win32: [
      path.join(process.env.PROGRAMFILES || '', 'Google/Chrome/Application/chrome.exe'),
      path.join(process.env['PROGRAMFILES(X86)'] || '', 'Google/Chrome/Application/chrome.exe'),
    ],
    linux: ['/opt/google/chrome/chrome'],
  }[process.platform] || [];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error('Google Chrome is not installed in its usual place');
  return found;
}

function parse(args) {
  const options = { signIn: false, skipBuild: false, screenshots: false, help: false, sites: [] };
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--sign-in') options.signIn = true;
    else if (args[i] === '--skip-build') options.skipBuild = true;
    else if (args[i] === '--screenshots') options.screenshots = true;
    else if (args[i] === '--help') options.help = true;
    else if (args[i] === '--site') {
      const id = args[++i];
      if (!SITES.some((site) => site.id === id)) throw new Error(`Unknown site: ${id || '(missing)'}`);
      options.sites.push(id);
    } else throw new Error(`Unknown option: ${args[i]}`);
  }
  return options;
}

function signIn(ids) {
  fs.mkdirSync(PROFILE, { recursive: true, mode: 0o700 });
  const urls = SITES.filter((site) => ids.length === 0 || ids.includes(site.id)).map((site) => site.url);
  console.log(`Sign in with TEST accounts in the window that opens, answer any cookie or terms prompts,
send nothing private, then quit that Chrome window.
The sign-ins are kept in ${PROFILE}`);
  // A plain Chrome with no automation attached: a person is using it.
  const child = spawn(
    chromePath(),
    [`--user-data-dir=${PROFILE}`, '--no-first-run', '--no-default-browser-check', ...urls],
    { stdio: 'ignore' },
  );
  child.on('error', (error) => { console.error(error.message); process.exitCode = 1; });
  child.on('exit', () => console.log('Done. Now run: npm run test:e2e:signed-in'));
}

function main() {
  let options;
  try {
    options = parse(process.argv.slice(2));
  } catch (error) {
    console.error(`${error.message}\n${USAGE}`);
    return 2;
  }
  if (options.help) { console.log(USAGE); return 0; }
  if (options.signIn) { signIn(options.sites); return 0; }
  if (!fs.existsSync(PROFILE)) {
    console.error('No test profile yet. First run: npm run test:e2e:signed-in -- --sign-in');
    return 2;
  }
  if (!options.skipBuild) {
    const build = spawnSync('npm', ['run', 'build'], { stdio: ['ignore', 'ignore', 'inherit'], shell: process.platform === 'win32' });
    if (build.status !== 0) { console.error('The extension build failed'); return 1; }
  }
  const result = spawnSync(
    process.execPath,
    [require.resolve('@playwright/test/cli'), 'test', '--config', path.resolve('e2e/live/signed-in/playwright.config.ts')],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        PG_SIGNED_IN_PROFILE: PROFILE,
        PG_SIGNED_IN_SITES: options.sites.join(','),
        PG_SIGNED_IN_SCREENSHOTS: options.screenshots ? '1' : '0',
      },
    },
  );
  return result.status ?? 1;
}

process.exitCode = main();
