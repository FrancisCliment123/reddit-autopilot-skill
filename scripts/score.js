#!/usr/bin/env node
/**
 * Reddit Autopilot — 3S Filter Scorer
 *
 * Scores a thread 0-100 based on the 3S framework:
 *   Specific  — they name a tool, stack, dollar amount, timeframe, constraint
 *   Stakes    — the problem affects money, time, risk, compliance
 *   Soon      — urgency signals ("help", "this week", "currently", "just")
 *
 * Plus bonuses for engagement signal (upvote ratio, comment count) and
 * penalties for known low-intent patterns ("thoughts?", "what do you think?").
 *
 * Usage:
 *   echo '<thread-json>' | node score.js
 *   node score.js <thread-json-file>
 *
 * Input: a single thread object (as produced by discover.js, one array element)
 * Output: JSON { score, breakdown: { specific, stakes, soon, engagement, penalty }, reason }
 */

const fs = require('fs');

const SPECIFIC_PATTERNS = [
  /\$\s?\d[\d,]*k?\b/i,                 // dollar amounts
  /\b\d+\s?%\b/,                         // percentages (fees, allocations)
  /\b\d+\s?(k|m)?\b\s?(saved|salary|income|portfolio|invested|debt|401k|ira|roth)/i,
  /\b(vanguard|fidelity|schwab|betterment|wealthfront|robinhood|edward jones|merrill|ameritrade|morgan stanley)\b/i,
  /\b(vti|voo|spy|qqq|bnd|vxus|target[-\s]?date|index fund|etf|mutual fund)\b/i,
  /\b(age|i'm|i am|i have|currently)\s+\d+/i,
  /\b(401k|ira|roth|hsa|529|hysa|cd|treasury|bond)\b/i,
];

const STAKES_PATTERNS = [
  /\b(retire(ment)?|inherit(ance|ed)|savings|emergency fund|debt|loan|mortgage|tuition|college)\b/i,
  /\b(lost|losing|lose|losing money|down \d+)/i,
  /\b(tax(es)?|irs|penalty|audit)\b/i,
  /\b(divorce|medical|layoff|fired|unemployed|bankruptcy)\b/i,
  /\b(fee|1%|\.\d+%|aum|expense ratio)\b/i,
];

const SOON_PATTERNS = [
  /\b(this week|this month|today|tomorrow|asap|urgent|right now|currently|just)\b/i,
  /\b(need|help|stuck|confused|don'?t know|unsure|overwhelmed)\b/i,
  /\?(\s*$|\n)/,                          // ends with a question
  /\b(advice|recommendations?|suggestions?)\b/i,
];

const LOW_INTENT_PATTERNS = [
  /\bthoughts\?\s*$/i,
  /\bwhat do you (all|guys) think/i,
  /\bam i on the right track\b/i,
  /\bjust wanted to share\b/i,
  /\bnot looking for advice\b/i,
  /\brant\b/i,
  /\bvent(ing)?\b/i,
];

function countMatches(text, patterns) {
  return patterns.reduce((n, re) => n + (re.test(text) ? 1 : 0), 0);
}

function scoreThread(t) {
  const text = `${t.title || ''}\n${t.selftext || ''}`;

  const specHits = countMatches(text, SPECIFIC_PATTERNS);
  const stakeHits = countMatches(text, STAKES_PATTERNS);
  const soonHits = countMatches(text, SOON_PATTERNS);
  const lowHits = countMatches(text, LOW_INTENT_PATTERNS);

  // Each axis caps at 30 points (3 hits = max)
  const specific = Math.min(30, specHits * 10);
  const stakes = Math.min(30, stakeHits * 10);
  const soon = Math.min(30, soonHits * 10);

  // Engagement bonus — thread has some pickup but not drowned out
  let engagement = 0;
  const comments = t.num_comments || 0;
  if (comments >= 2 && comments <= 40) engagement += 5;
  if ((t.upvote_ratio ?? 1) >= 0.8) engagement += 3;
  if (t.score >= 5) engagement += 2;

  // Penalties
  const penalty = lowHits * 15;

  const raw = specific + stakes + soon + engagement - penalty;
  const score = Math.max(0, Math.min(100, raw));

  return {
    score,
    breakdown: { specific, stakes, soon, engagement, penalty },
    reason: score >= 70
      ? 'high-intent pain point'
      : score >= 40
        ? 'medium — borderline'
        : 'low — skip',
  };
}

function readInput() {
  const arg = process.argv[2];
  if (arg && fs.existsSync(arg)) {
    return JSON.parse(fs.readFileSync(arg, 'utf8'));
  }
  const stdin = fs.readFileSync(0, 'utf8');
  return JSON.parse(stdin);
}

function main() {
  const input = readInput();
  // Accept a single thread or an array; output matches input shape
  if (Array.isArray(input)) {
    const scored = input.map(t => ({ ...t, scoring: scoreThread(t) }));
    console.log(JSON.stringify(scored, null, 2));
  } else {
    console.log(JSON.stringify(scoreThread(input), null, 2));
  }
}

main();
