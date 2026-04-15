#!/usr/bin/env node
/**
 * Reddit Autopilot — Thread Discovery
 *
 * Searches each target subreddit for recent threads matching any of the
 * configured keywords. Returns candidates as a JSON array, newest first,
 * filtered to threads younger than config.limits.max_thread_age_hours.
 *
 * Usage: node discover.js <config-name>
 *   (config-name is the filename in config/ without .json — e.g. "wealthmaia")
 *
 * Output: JSON array of { id, sub, title, author, url, permalink,
 *                         created_utc, age_hours, score, num_comments,
 *                         selftext, matched_keywords }
 */

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const SKILL_ROOT = path.resolve(__dirname, '..');
const UA = 'reddit-autopilot/1.0 (by /u/openclaw-skill)';

function fetchJson(url) {
  const raw = execSync(
    `curl -s -L -A ${JSON.stringify(UA)} --url ${JSON.stringify(url)}`,
    { encoding: 'utf8', timeout: 20000, maxBuffer: 10 * 1024 * 1024, shell: true }
  );
  try { return JSON.parse(raw); } catch { return null; }
}

function loadConfig(name) {
  const configPath = path.join(SKILL_ROOT, 'config', `${name}.json`);
  if (!fs.existsSync(configPath)) {
    console.error(`Config not found: ${configPath}`);
    process.exit(2);
  }
  return JSON.parse(fs.readFileSync(configPath, 'utf8'));
}

function matchedKeywords(title, body, keywords) {
  const hay = `${title}\n${body}`.toLowerCase();
  return keywords.filter(k => hay.includes(k.toLowerCase()));
}

function fetchNewPostsInSub(sub, limit = 50) {
  // One call per sub instead of one per keyword. Much cleaner traffic pattern,
  // less bot-like, and gives us 100% coverage of recent posts (vs ~40% with
  // keyword-search, which only returns BM25-ranked results for that keyword).
  const url = `https://www.reddit.com/r/${sub}/new.json?limit=${limit}`;
  const data = fetchJson(url);
  if (!data || !data.data || !data.data.children) return [];
  return data.data.children.map(c => c.data);
}

async function main() {
  const configName = process.argv[2] || 'wealthmaia';
  const cfg = loadConfig(configName);
  const maxAgeHours = cfg.limits?.max_thread_age_hours ?? 24;
  const perSubLimit = cfg.limits?.new_posts_per_sub ?? 50;
  const now = Date.now() / 1000;
  const seen = new Set();
  const out = [];

  for (const sub of cfg.target_subs) {
    const posts = fetchNewPostsInSub(sub, perSubLimit);

    for (const p of posts) {
      if (!p || !p.id || seen.has(p.id)) continue;
      seen.add(p.id);

      const ageHours = (now - p.created_utc) / 3600;
      if (ageHours > maxAgeHours) continue;
      if (p.locked || p.archived || p.stickied) continue;
      if (p.removed_by_category) continue;

      // Keyword match happens LOCALLY now — no extra network cost.
      // Only keep posts that literally match one of our keywords in title/body.
      // (No BM25 fallback: /new.json doesn't imply relevance, so without a
      //  literal match there's no reason to include a random post.)
      const matched = matchedKeywords(p.title || '', p.selftext || '', cfg.keywords);
      if (matched.length === 0) continue;

      out.push({
        id: p.id,
        sub: p.subreddit,
        title: p.title,
        author: p.author,
        url: `https://www.reddit.com${p.permalink}`,
        permalink: p.permalink,
        created_utc: p.created_utc,
        age_hours: Math.round(ageHours * 10) / 10,
        score: p.score,
        num_comments: p.num_comments,
        upvote_ratio: p.upvote_ratio,
        selftext: (p.selftext || '').slice(0, 2000),
        flair: p.link_flair_text,
        matched_keywords: matched,
      });
    }

    // Gentle spacing between subs — 500ms keeps us well under Reddit's 60/min limit
    // and looks like a human browsing.
    execSync('node -e "setTimeout(()=>{}, 500)"', { stdio: 'ignore' });
  }

  // newest first
  out.sort((a, b) => b.created_utc - a.created_utc);

  console.log(JSON.stringify(out, null, 2));
}

main().catch(e => {
  console.error('discover error:', e.message);
  process.exit(1);
});
