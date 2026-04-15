#!/usr/bin/env node
/**
 * Reddit Autopilot — Top-Level Post Reply via Playwright + Chrome CDP
 *
 * Unlike reddit-feedback/scripts/reply.js (which replies UNDER a comment),
 * this script posts a top-level comment on a submission. That's what the
 * autopilot needs: maximum visibility, OP sees it directly.
 *
 * Uses the same browser-profile junction trick as reply.js so it piggybacks
 * on the user's real Reddit session. No API keys.
 *
 * Usage:
 *   node post-reply.js <post_url> "reply text" [--browser chrome|brave] [--profile-dir <path>]
 *
 * Reply text: inline OR via --text-file <path> to avoid shell escaping issues.
 *
 * --profile-dir <path>: use a dedicated bot profile dir (recommended). The bot
 *   logs into Reddit ONCE in that profile, then every subsequent run reuses
 *   the session and leaves your main Chrome untouched (no taskkill).
 *   Without this flag, the script kills your Chrome and junction-links your
 *   main profile (fine for one-off use, bad for background crons).
 *
 * On success: prints JSON { success, post_id, replied_as, browser, timestamp }
 * On failure: prints error to stderr, exits non-zero.
 */

const { chromium } = require('playwright');
const { execSync, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');

const platform = os.platform();
const DEBUG_PORT = 9223; // different from reply.js's default so they don't collide

function getBrowserPaths() {
  if (platform === 'darwin') {
    return {
      chrome: {
        exe: [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          path.join(os.homedir(), 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
        ],
        userDataDir: path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome'),
        linkDir: path.join(os.tmpdir(), 'chrome-autopilot-profile'),
        processName: 'Google Chrome',
      },
      brave: {
        exe: [
          '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
        ],
        userDataDir: path.join(os.homedir(), 'Library', 'Application Support', 'BraveSoftware', 'Brave-Browser'),
        linkDir: path.join(os.tmpdir(), 'brave-autopilot-profile'),
        processName: 'Brave Browser',
      },
    };
  }
  if (platform === 'linux') {
    return {
      chrome: {
        exe: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/snap/bin/chromium', '/usr/bin/chromium-browser'],
        userDataDir: path.join(os.homedir(), '.config', 'google-chrome'),
        linkDir: path.join(os.tmpdir(), 'chrome-autopilot-profile'),
        processName: 'chrome',
      },
      brave: {
        exe: ['/usr/bin/brave-browser', '/usr/bin/brave-browser-stable', '/snap/bin/brave'],
        userDataDir: path.join(os.homedir(), '.config', 'BraveSoftware', 'Brave-Browser'),
        linkDir: path.join(os.tmpdir(), 'brave-autopilot-profile'),
        processName: 'brave',
      },
    };
  }
  // Windows
  return {
    chrome: {
      exe: [
        path.join(os.homedir(), 'AppData', 'Local', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      ],
      userDataDir: path.join(os.homedir(), 'AppData', 'Local', 'Google', 'Chrome', 'User Data'),
      linkDir: path.join(os.homedir(), 'AppData', 'Local', 'Temp', 'chrome-autopilot-profile'),
      processName: 'chrome.exe',
    },
    brave: {
      exe: [
        path.join(os.homedir(), 'AppData', 'Local', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
        'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
      ],
      userDataDir: path.join(os.homedir(), 'AppData', 'Local', 'BraveSoftware', 'Brave-Browser', 'User Data'),
      linkDir: path.join(os.homedir(), 'AppData', 'Local', 'Temp', 'brave-autopilot-profile'),
      processName: 'brave.exe',
    },
  };
}

const BROWSER_PATHS = getBrowserPaths();

function findExe(browserName) {
  const paths = BROWSER_PATHS[browserName]?.exe || [];
  for (const p of paths) if (fs.existsSync(p)) return p;
  return null;
}

function killBrowser(processName) {
  try {
    if (platform === 'win32') {
      execSync(`taskkill /F /IM ${processName} 2>NUL`, { stdio: 'ignore', shell: true });
    } else {
      execSync(`pkill -f "${processName}" 2>/dev/null`, { stdio: 'ignore', shell: true });
    }
  } catch {}
}

function createLink(target, linkPath) {
  try {
    if (platform === 'win32') {
      execSync(`rmdir "${linkPath}" 2>NUL`, { stdio: 'ignore', shell: true });
    } else {
      execSync(`rm -f "${linkPath}" 2>/dev/null`, { stdio: 'ignore', shell: true });
    }
  } catch {}
  if (platform === 'win32') {
    execSync(`mklink /J "${linkPath}" "${target}"`, { stdio: 'ignore', shell: true });
  } else {
    execSync(`ln -s "${target}" "${linkPath}"`, { stdio: 'ignore', shell: true });
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function humanDelay(min = 800, max = 2500) { return sleep(min + Math.random() * (max - min)); }

function waitForDebugger(port, maxWait = 20000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      const req = http.get(`http://127.0.0.1:${port}/json/version`, res => {
        let data = ''; res.on('data', c => data += c); res.on('end', () => resolve(data));
      });
      req.on('error', () => {
        if (Date.now() - start > maxWait) reject(new Error('Timed out waiting for browser'));
        else setTimeout(check, 500);
      });
      req.end();
    };
    check();
  });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length < 2) {
    console.error('Usage: node post-reply.js <post_url> "reply text" [--browser chrome|brave]');
    console.error('   or: node post-reply.js <post_url> --text-file <path> [--browser chrome|brave]');
    process.exit(1);
  }

  const postUrl = args[0];
  let replyText = args[1];
  let browserName = 'chrome';
  let profileDirOverride = null;   // --profile-dir: dedicated bot profile, no kill needed
  let dryRun = false;              // --dry-run: run full flow except final submit
  let slowMo = false;              // --slow: longer human-visible delays for demos

  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--text-file' && args[i + 1]) {
      replyText = fs.readFileSync(args[i + 1], 'utf8').trim();
    }
    if (args[i] === '--browser' && args[i + 1]) {
      browserName = args[i + 1].toLowerCase();
    }
    if (args[i] === '--profile-dir' && args[i + 1]) {
      profileDirOverride = args[i + 1];
    }
    if (args[i] === '--dry-run') dryRun = true;
    if (args[i] === '--slow') slowMo = true;
  }

  // Extract post ID for logging
  const postIdMatch = postUrl.match(/\/comments\/(\w+)/);
  const postId = postIdMatch ? postIdMatch[1] : 'unknown';

  const config = BROWSER_PATHS[browserName];
  if (!config) { console.error(`Unknown browser: ${browserName}`); process.exit(1); }

  const exePath = findExe(browserName);
  if (!exePath) { console.error(`${browserName} not found`); process.exit(1); }

  console.log(`Browser: ${browserName}`);
  console.log(`Target post: ${postUrl}`);
  console.log(`Reply preview: "${replyText.slice(0, 80)}${replyText.length > 80 ? '...' : ''}"`);
  console.log('');

  // Mode A (default, main-profile): kill existing Chrome, junction-link user's profile, launch.
  // Mode B (--profile-dir set, dedicated bot profile): don't kill anything, just launch Chrome
  //   with the dedicated profile dir. User's main Chrome stays untouched.
  const useDedicated = Boolean(profileDirOverride);
  const launchProfile = useDedicated ? profileDirOverride : config.linkDir;

  let browser;
  try {
    if (useDedicated) {
      console.log('Step 1: Using dedicated bot profile (main Chrome left alone)...');
      // No killBrowser, no junction — just ensure the profile dir exists.
      if (!fs.existsSync(profileDirOverride)) {
        fs.mkdirSync(profileDirOverride, { recursive: true });
      }
    } else {
      console.log('Step 1: Closing browser...');
      killBrowser(config.processName);
      await sleep(1500);

      console.log('Step 2: Setting up profile link...');
      createLink(config.userDataDir, config.linkDir);
    }

    console.log('Step 3: Launching browser...');
    const child = spawn(exePath, [
      `--remote-debugging-port=${DEBUG_PORT}`,
      `--user-data-dir=${launchProfile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-blink-features=AutomationControlled',
      'about:blank',
    ], { detached: true, stdio: 'ignore', shell: true });
    child.unref();

    console.log('Step 4: Waiting for browser...');
    await waitForDebugger(DEBUG_PORT);
    console.log('Browser ready.');

    console.log('Step 5: Connecting...');
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${DEBUG_PORT}`);
    const context = browser.contexts()[0];
    const page = context.pages()[0] || await context.newPage();

    // Force old.reddit.com — same-DOM on new reddit is a nightmare
    let oldRedditUrl = postUrl.replace('www.reddit.com', 'old.reddit.com');
    if (!oldRedditUrl.includes('old.reddit.com')) oldRedditUrl = postUrl.replace('reddit.com', 'old.reddit.com');

    console.log('Step 6: Navigating to old.reddit.com...');
    await page.goto(oldRedditUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await humanDelay(2000, 3000);

    console.log('Step 7: Verify login...');
    await humanDelay(1500, 2500); // extra settle time for cookies/session
    let userSpan = await page.$('.user a[href*="/user/"]');
    if (!userSpan) userSpan = await page.$('.user a');
    if (!userSpan) {
      // Diagnostic: where are we, what's on the page?
      const url = page.url();
      const title = await page.title().catch(() => '?');
      const bodyStart = await page.evaluate(() => document.body?.innerText?.slice(0, 300) || '[no body]').catch(() => '?');
      console.error('ERROR: Not logged into Reddit.');
      console.error('  current URL:', url);
      console.error('  page title:', title);
      console.error('  body preview:', JSON.stringify(bodyStart));
      process.exit(1);
    }
    const username = (await userSpan.textContent()).trim();
    console.log(`Logged in as "${username}"`);

    // Check post is not locked/archived
    const lockedBanner = await page.$('.locked-tagline, .archived-tagline');
    if (lockedBanner) {
      console.error('ERROR: Post is locked or archived.');
      process.exit(1);
    }

    console.log('Step 8: Finding top-level comment form...');
    // The top-level reply form lives DIRECTLY under .commentarea on old.reddit.com.
    // It's wrapped in `.usertext.cloneable` — the "cloneable" class distinguishes the
    // top form from inline reply forms inside individual comment threads.
    const topForm = await page.$('.commentarea > .usertext.cloneable');
    if (!topForm) {
      console.error('ERROR: Top-level comment form not found. Post may have comments disabled.');
      process.exit(1);
    }
    const textarea = await topForm.$('textarea[name="text"]');
    if (!textarea) { console.error('ERROR: Textarea not found in top form.'); process.exit(1); }

    console.log('Step 9: Typing reply...');
    await textarea.click();
    await humanDelay(slowMo ? 1500 : 300, slowMo ? 3000 : 600);
    // Type character-by-character in slow mode so the demo is watchable
    if (slowMo) {
      await textarea.type(replyText, { delay: 15 });
    } else {
      await textarea.fill(replyText);
    }
    await humanDelay(slowMo ? 3000 : 1200, slowMo ? 5000 : 2200);

    const saveBtn = await topForm.$('button.save');
    if (!saveBtn) { console.error('ERROR: Save button not found.'); process.exit(1); }

    if (dryRun) {
      console.log('Step 10: DRY RUN — NOT clicking Save. Reply is typed into the form but not submitted.');
      if (slowMo) {
        console.log('        Pausing 8 seconds so you can see the filled form in the browser...');
        await sleep(8000);
      }
      console.log('');
      console.log(JSON.stringify({
        success: true,
        dry_run: true,
        post_id: postId,
        post_url: postUrl,
        reply_chars: replyText.length,
        replied_as: username,
        browser: browserName,
        note: 'form was filled but NOT submitted — no post made',
        timestamp: new Date().toISOString(),
      }));
      return;
    }

    console.log('Step 10: Submitting...');
    await saveBtn.click();
    await humanDelay(3500, 5500);

    // Check for Reddit-side rejection (rate limit, filtered, banned sub, etc.)
    const errorEl = await topForm.$('.error');
    if (errorEl) {
      const errorText = (await errorEl.textContent()).trim();
      if (errorText) { console.error(`Reddit error: ${errorText}`); process.exit(1); }
    }

    console.log('');
    console.log(JSON.stringify({
      success: true,
      post_id: postId,
      post_url: postUrl,
      reply_chars: replyText.length,
      replied_as: username,
      browser: browserName,
      timestamp: new Date().toISOString(),
    }));
  } catch (e) {
    console.error('Fatal error:', e.message);
    process.exit(1);
  } finally {
    if (browser) try { await browser.close(); } catch {}
  }
}

main();
