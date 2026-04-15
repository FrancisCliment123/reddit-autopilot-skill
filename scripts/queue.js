#!/usr/bin/env node
/**
 * Reddit Autopilot — Queue Helpers
 *
 * Read/manipulate queue.json — the list of candidates the ANALYZE cron
 * produced and the RESPOND cron consumes.
 *
 * Usage:
 *   node queue.js peek              → prints top unprocessed item as JSON
 *   node queue.js list [N]          → prints top N items (default 10), summary form
 *   node queue.js mark-done <id>    → removes item from queue (after successful post)
 *   node queue.js remove <id>       → removes item (e.g. guard blocked it, don't retry)
 *   node queue.js size              → prints queue length
 */

const fs = require('fs');
const path = require('path');

const SKILL_ROOT = path.resolve(__dirname, '..');
const QUEUE_PATH = path.join(SKILL_ROOT, 'queue.json');

function loadQueue() {
  if (!fs.existsSync(QUEUE_PATH)) return { items: [] };
  try { return JSON.parse(fs.readFileSync(QUEUE_PATH, 'utf8')); }
  catch { return { items: [] }; }
}

function saveQueue(q) {
  fs.writeFileSync(QUEUE_PATH, JSON.stringify(q, null, 2));
}

function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const q = loadQueue();

  switch (cmd) {
    case 'peek': {
      const top = q.items[0] || null;
      console.log(JSON.stringify(top, null, 2));
      break;
    }
    case 'list': {
      const n = parseInt(args[0], 10) || 10;
      const summary = q.items.slice(0, n).map(i => ({
        id: i.id,
        score: i.score,
        sub: i.sub,
        age_hours: i.age_hours,
        title: i.title,
        url: i.url,
      }));
      console.log(JSON.stringify(summary, null, 2));
      break;
    }
    case 'mark-done':
    case 'remove': {
      const id = args[0];
      if (!id) { console.log(JSON.stringify({ ok: false, reason: 'usage: ' + cmd + ' <id>' })); process.exit(2); }
      const before = q.items.length;
      q.items = q.items.filter(i => i.id !== id);
      saveQueue(q);
      console.log(JSON.stringify({ ok: true, removed: before - q.items.length, queue_size: q.items.length }));
      break;
    }
    case 'size': {
      console.log(JSON.stringify({ size: q.items.length }));
      break;
    }
    default:
      console.log(JSON.stringify({ error: 'unknown_command', usage: 'peek | list [N] | mark-done <id> | remove <id> | size' }));
      process.exit(2);
  }
}

main();
