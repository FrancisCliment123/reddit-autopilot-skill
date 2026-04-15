#!/usr/bin/env node
/**
 * Reddit Autopilot — Safety Guard + State Log
 *
 * Enforces rate limits, dedup, cooldowns, and the kill-switch file.
 * Also appends to state.json after a successful post.
 *
 * Usage:
 *   node guard.js check <post-url> <config-name>
 *     → {"ok": true}   or   {"ok": false, "reason": "..."}
 *
 *   node guard.js log <post-url> <config-name> <sub> <author> "<reply-text>"
 *     → appends an entry to state.json; prints {"logged": true}
 *
 * state.json structure:
 *   { "replies": [ { ts, url, sub, author, config, reply_excerpt } ... ] }
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SKILL_ROOT = path.resolve(__dirname, '..');
const STATE_PATH = path.join(SKILL_ROOT, 'state.json');
const PAUSE_PATH = path.join(SKILL_ROOT, '.PAUSE');

function loadConfig(name) {
  const p = path.join(SKILL_ROOT, 'config', `${name}.json`);
  if (!fs.existsSync(p)) {
    console.log(JSON.stringify({ ok: false, reason: 'config_not_found' }));
    process.exit(2);
  }
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function loadState() {
  if (!fs.existsSync(STATE_PATH)) return { replies: [] };
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); }
  catch { return { replies: [] }; }
}

function saveState(s) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(s, null, 2));
}

function normalizeUrl(u) {
  return u.trim().replace(/\/+$/, '').replace(/\.json$/, '').toLowerCase();
}

function hoursSince(ts) {
  return (Date.now() - new Date(ts).getTime()) / 3_600_000;
}

function tokenOverlapRatio(a, b) {
  const ta = new Set(a.toLowerCase().split(/\W+/).filter(t => t.length >= 4));
  const tb = new Set(b.toLowerCase().split(/\W+/).filter(t => t.length >= 4));
  if (ta.size === 0 || tb.size === 0) return 0;
  let overlap = 0;
  for (const t of ta) if (tb.has(t)) overlap++;
  return overlap / Math.min(ta.size, tb.size);
}

function check(postUrl, configName) {
  if (fs.existsSync(PAUSE_PATH)) {
    return { ok: false, reason: 'PAUSE_file_present' };
  }

  const cfg = loadConfig(configName);
  const state = loadState();
  const limits = cfg.limits || {};
  const urlKey = normalizeUrl(postUrl);

  // 1. Already replied to this exact post?
  if (state.replies.some(r => normalizeUrl(r.url) === urlKey)) {
    return { ok: false, reason: 'already_replied_to_post' };
  }

  // 2. Daily cap
  const last24h = state.replies.filter(r => hoursSince(r.ts) < 24);
  if (last24h.length >= (limits.max_replies_per_day ?? 2)) {
    return { ok: false, reason: 'daily_cap_hit', count: last24h.length };
  }

  // 3. Min minutes between replies
  if (state.replies.length > 0) {
    const last = state.replies[state.replies.length - 1];
    const minutesSince = hoursSince(last.ts) * 60;
    const minGap = limits.min_minutes_between_replies ?? 180;
    if (minutesSince < minGap) {
      return { ok: false, reason: 'cooldown_active', minutes_remaining: Math.ceil(minGap - minutesSince) };
    }
  }

  return { ok: true };
}

function checkWithContext(postUrl, configName, sub, author) {
  // First-pass checks
  const base = check(postUrl, configName);
  if (!base.ok) return base;

  const cfg = loadConfig(configName);
  const state = loadState();
  const limits = cfg.limits || {};

  // 4. Author cooldown
  if (author && author !== '[deleted]') {
    const authorDays = limits.author_cooldown_days ?? 30;
    const recentToAuthor = state.replies.find(r =>
      r.author === author && hoursSince(r.ts) < authorDays * 24
    );
    if (recentToAuthor) {
      return { ok: false, reason: 'author_cooldown_active', last_reply_ts: recentToAuthor.ts };
    }
  }

  // 5. Sub cooldown
  if (sub) {
    const subHours = limits.sub_cooldown_hours ?? 12;
    const recentInSub = state.replies.find(r =>
      r.sub?.toLowerCase() === sub.toLowerCase() && hoursSince(r.ts) < subHours
    );
    if (recentInSub) {
      return { ok: false, reason: 'sub_cooldown_active', last_reply_ts: recentInSub.ts };
    }
  }

  return { ok: true };
}

function checkDraft(draftText, configName) {
  // Token-overlap check against last 30 days of replies
  const state = loadState();
  const recent = state.replies.filter(r => hoursSince(r.ts) < 30 * 24);
  for (const r of recent) {
    const ratio = tokenOverlapRatio(draftText, r.reply_excerpt || '');
    if (ratio > 0.4) {
      return { ok: false, reason: 'token_overlap_too_high', ratio: ratio.toFixed(2), against: r.url };
    }
  }
  // Length sanity
  const words = draftText.split(/\s+/).filter(Boolean).length;
  if (words < 50) return { ok: false, reason: 'draft_too_short', words };
  if (words > 250) return { ok: false, reason: 'draft_too_long', words };

  // Spam-pattern openers
  const openers = [/^great question/i, /^happy to help/i, /^love this question/i, /^i totally understand/i];
  if (openers.some(re => re.test(draftText.trim()))) {
    return { ok: false, reason: 'ai_slop_opener' };
  }

  return { ok: true };
}

function log(postUrl, configName, sub, author, replyText) {
  const state = loadState();
  state.replies.push({
    ts: new Date().toISOString(),
    url: postUrl,
    sub: sub || null,
    author: author || null,
    config: configName,
    reply_excerpt: (replyText || '').slice(0, 600),
    hash: crypto.createHash('sha1').update(replyText || '').digest('hex').slice(0, 12),
  });
  // Keep at most last 5000 entries
  if (state.replies.length > 5000) state.replies = state.replies.slice(-5000);
  saveState(state);
  return { logged: true, total_replies: state.replies.length };
}

function main() {
  const [cmd, ...args] = process.argv.slice(2);
  switch (cmd) {
    case 'check': {
      const [url, config, sub, author] = args;
      if (!url || !config) { console.log(JSON.stringify({ ok: false, reason: 'usage: check <url> <config> [<sub> <author>]' })); process.exit(2); }
      const result = (sub || author) ? checkWithContext(url, config, sub, author) : check(url, config);
      console.log(JSON.stringify(result));
      break;
    }
    case 'check-draft': {
      const [config] = args;
      if (!config) { console.log(JSON.stringify({ ok: false, reason: 'usage: check-draft <config> <stdin=draft>' })); process.exit(2); }
      const draft = fs.readFileSync(0, 'utf8');
      console.log(JSON.stringify(checkDraft(draft, config)));
      break;
    }
    case 'log': {
      const [url, config, sub, author, reply] = args;
      if (!url || !config) { console.log(JSON.stringify({ logged: false, reason: 'usage: log <url> <config> <sub> <author> <reply>' })); process.exit(2); }
      console.log(JSON.stringify(log(url, config, sub, author, reply || '')));
      break;
    }
    default:
      console.log(JSON.stringify({ error: 'unknown_command', usage: 'check | check-draft | log' }));
      process.exit(2);
  }
}

main();
