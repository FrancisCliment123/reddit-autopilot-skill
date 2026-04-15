#!/usr/bin/env node
/**
 * Reddit Autopilot — Analyze Tick
 *
 * Single command for the ANALYZE cron. Runs discover + score internally,
 * dedupes against state.json (already-replied) and existing queue entries,
 * writes the top candidates to queue.json (highest score first).
 *
 * Usage: node analyze.js <config-name> [--top N]
 *
 * Output (stdout): one JSON line summarizing the tick
 *   {"tick":"<iso>","action":"queued","added":3,"queue_size":7}
 *   {"tick":"<iso>","action":"no_new_candidates","queue_size":4}
 */

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const SKILL_ROOT = path.resolve(__dirname, '..');
const QUEUE_PATH = path.join(SKILL_ROOT, 'queue.json');
const STATE_PATH = path.join(SKILL_ROOT, 'state.json');

function loadConfig(name) {
  const p = path.join(SKILL_ROOT, 'config', `${name}.json`);
  if (!fs.existsSync(p)) {
    console.log(JSON.stringify({ tick: new Date().toISOString(), action: 'error', reason: 'config_not_found', config: name }));
    process.exit(2);
  }
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function loadJson(p, fallback) {
  if (!fs.existsSync(p)) return fallback;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch { return fallback; }
}

function saveQueue(q) {
  fs.writeFileSync(QUEUE_PATH, JSON.stringify(q, null, 2));
}

function normalizeUrl(u) {
  return (u || '').trim().replace(/\/+$/, '').replace(/\.json$/, '').toLowerCase();
}

function runPipeline(configName) {
  // Run discover + score in-process by spawning the scripts (keeps each script
  // simple and independently testable).
  const discoverRaw = execSync(
    `node ${JSON.stringify(path.join(SKILL_ROOT, 'scripts', 'discover.js'))} ${JSON.stringify(configName)}`,
    { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024, stdio: ['pipe', 'pipe', 'inherit'] }
  );
  const scoredRaw = execSync(
    `node ${JSON.stringify(path.join(SKILL_ROOT, 'scripts', 'score.js'))}`,
    { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024, input: discoverRaw }
  );
  return JSON.parse(scoredRaw);
}

function main() {
  const configName = process.argv[2] || 'wealthmaia';
  const topArgIdx = process.argv.indexOf('--top');
  const topN = topArgIdx > 0 ? parseInt(process.argv[topArgIdx + 1], 10) : 10;

  const cfg = loadConfig(configName);
  const minScore = cfg.limits?.min_thread_score ?? 70;

  const scored = runPipeline(configName);
  const qualified = scored
    .filter(t => (t.scoring?.score ?? 0) >= minScore)
    .sort((a, b) => b.scoring.score - a.scoring.score);

  const state = loadJson(STATE_PATH, { replies: [] });
  const queue = loadJson(QUEUE_PATH, { items: [] });

  const repliedUrls = new Set(state.replies.map(r => normalizeUrl(r.url)));
  const queuedUrls = new Set(queue.items.map(i => normalizeUrl(i.url)));

  const fresh = [];
  for (const t of qualified) {
    const key = normalizeUrl(t.url);
    if (repliedUrls.has(key)) continue;          // already posted
    if (queuedUrls.has(key)) continue;           // already queued
    fresh.push({
      id: t.id,
      sub: t.sub,
      author: t.author,
      url: t.url,
      title: t.title,
      score: t.scoring.score,
      breakdown: t.scoring.breakdown,
      age_hours: t.age_hours,
      num_comments: t.num_comments,
      matched_keywords: t.matched_keywords,
      selftext: t.selftext,
      queued_at: new Date().toISOString(),
      config: configName,
    });
    if (fresh.length >= topN) break;
  }

  // Merge: keep existing queue items that aren't stale, prepend new ones sorted by score.
  const maxAge = cfg.limits?.max_thread_age_hours ?? 24;
  const nowSec = Date.now() / 1000;
  const stillFresh = queue.items.filter(item => {
    // queued_at is ISO; but we track thread age, not queue age, via age_hours at queue time.
    // Drop items queued more than maxAge hours ago (thread is probably stale now).
    const queuedAgeHours = (Date.now() - new Date(item.queued_at).getTime()) / 3_600_000;
    return queuedAgeHours < maxAge;
  });

  const merged = [...fresh, ...stillFresh].sort((a, b) => b.score - a.score);
  // cap queue size
  const capped = merged.slice(0, 50);

  saveQueue({ items: capped });

  const summary = {
    tick: new Date().toISOString(),
    action: fresh.length > 0 ? 'queued' : 'no_new_candidates',
    added: fresh.length,
    queue_size: capped.length,
    top_score: capped[0]?.score ?? null,
  };
  console.log(JSON.stringify(summary));
}

main();
