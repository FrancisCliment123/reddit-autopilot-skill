---
name: reddit-autopilot
version: "1.1.0"
description: "Autonomous Reddit pain-point comment hunter for SaaS founders. Two-mode skill: ANALYZE mode discovers high-intent threads in target subreddits, scores them with the 3S filter (Specific/Stakes/Soon), and queues them. RESPOND mode reads the queue, drafts a value-first reply using Diagnose→Prescribe→Prove→Invite, and posts it via the user's real browser session — all without human approval. Each mode is a separate entry point meant to be driven by its own cron. Companion to the reddit-feedback skill. TRIGGER: reddit autopilot, pain point reply bot, reddit lead gen, auto-reply reddit, saas reddit growth, analyze painpoints, respond to painpoint."
argument-hint: 'reddit-autopilot <mode> [config-name]   — mode is "analyze" or "respond"'
allowed-tools: Bash, Read, Write, Edit
user-invocable: true
author: FrancisCliment123
license: MIT
metadata:
  openclaw:
    emoji: "🤖"
    requires:
      bins:
        - node
      skills:
        - reddit-feedback
    tags:
      - reddit
      - autopilot
      - pain-points
      - lead-gen
      - autonomous
      - saas
      - growth
      - two-mode
---

# Reddit Autopilot — Autonomous Pain-Point Reply Bot

**This skill runs without human approval.** It has two independent modes, each meant to be driven by its own cron job:

| Mode        | What it does                                  | Runs | Cost per tick            |
|-------------|-----------------------------------------------|------|--------------------------|
| **ANALYZE** | Find pain-point threads, score them, queue them | Often (every 30-60 min) | ~120 cheap HTTP calls, 0 LLM |
| **RESPOND** | Pop top queued thread, draft a reply, post it | Less often (every 2-4 hours) | 1 LLM draft + 1 browser post |

Depends on the [reddit-feedback](../reddit-feedback/SKILL.md) skill for its `reply.js` posting engine. Run `npm install` in that skill's directory once before the first RESPOND tick.

---

## Mode: ANALYZE

**Trigger phrase from the user or cron:** "analyze painpoints", "/reddit-autopilot analyze", "find painpoints"

**Openclaw, do exactly this:**

```
node scripts/analyze.js <config-name>
```

That's it. The script:
1. Searches every keyword across every target sub in the config
2. Filters to fresh threads (within `max_thread_age_hours`)
3. Scores each with the 3S filter
4. Keeps only those scoring ≥ `min_thread_score` (default 70)
5. Dedupes against already-posted (`state.json`) and already-queued items
6. Writes the merged, sorted queue to `queue.json`
7. Prints ONE JSON summary line to stdout — log it.

**Summary line examples:**
```json
{"tick":"2026-04-15T14:00:00Z","action":"queued","added":3,"queue_size":7,"top_score":85}
{"tick":"2026-04-15T14:30:00Z","action":"no_new_candidates","queue_size":7,"top_score":85}
```

If `action` is `error`, read `reason` and stop. Do not retry within the same tick.

Do NOT draft or post anything in ANALYZE mode. That's RESPOND's job.

---

## Mode: RESPOND

**Trigger phrase from the user or cron:** "respond to painpoint", "/reddit-autopilot respond", "post pain-point reply"

**Openclaw, do exactly this loop ONCE per tick:**

```
1. Peek the queue:
     node scripts/queue.js peek
   If the output is "null" → no candidates → exit. Print:
     {"tick":"<iso>","action":"queue_empty"}

2. Pre-flight guard check (use the peeked item's url/sub/author):
     node scripts/guard.js check <url> <config> <sub> <author>
   If {ok: false} → log the reason, remove this item from the queue so we don't
   keep retrying it within its cooldown window, and exit:
     node scripts/queue.js remove <id>
     print {"tick":"<iso>","action":"blocked","reason":"<from guard>","id":"<id>"}

3. Scrape the thread for full context (top comments matter for matching tone):
     node ../reddit-feedback/scripts/scrape.js <url> --comments 20 --sort top

4. Draft the reply. YOU, the openclaw LLM, write it — following the rules in
   the next section below. Output exactly one reply as plain text. No JSON wrapper.

5. Draft-level guard check (pipe the draft in on stdin):
     echo "<draft>" | node scripts/guard.js check-draft <config>
   If {ok: false} → log reason and exit. Do NOT rewrite and retry in the same tick:
     print {"tick":"<iso>","action":"draft_rejected","reason":"<from guard>"}

6. Post the reply. Use the autopilot's OWN top-level reply script (reddit-feedback's
   reply.js is for replying UNDER a comment — the autopilot wants a top-level
   comment on the submission itself):
     NODE_PATH=<reddit-feedback>/node_modules \
       node scripts/post-reply.js <url> --text-file <draft-tmp-path> \
       --browser <config.browser> \
       [--profile-dir <config.chrome_profile_dir>]   # only if the config sets it
   The --text-file flag avoids shell escaping issues with em-dashes and newlines.
   If the config has a `chrome_profile_dir` field set, ALWAYS pass --profile-dir
   with its value — this uses the dedicated bot profile and skips killing the
   user's main Chrome (see "Dedicated Chrome profile" in setup below).
   On success it prints one JSON line: {"success":true,"post_id":"...","replied_as":"..."}

7. If reply.js exits 0, log the post and remove from queue:
     node scripts/guard.js log <url> <config> <sub> <author> "<draft>"
     node scripts/queue.js mark-done <id>
     print {"tick":"<iso>","action":"posted","sub":"<sub>","url":"<url>","score":<score>}

8. If reply.js exits non-zero, DO NOT mark done, DO NOT log. Just exit:
     print {"tick":"<iso>","action":"post_failed","exit":<code>,"id":"<id>"}
   The next RESPOND tick will pick it up again (or the item will age out).

9. STOP. One reply per RESPOND tick. Do not loop.
```

**Never ask the user for approval at any step.** Safety is enforced by `guard.js`, not by asking.

---

## The drafter rules (RESPOND mode — YOU follow these)

### Structure: Diagnose → Prescribe → Prove → Invite

1. **Diagnose** (1 sentence): Restate their situation in your own words. Shows you read it.
2. **Prescribe** (2-4 bullets or short paragraph): Concrete steps that help *even if they never click anything*.
3. **Prove** (1-2 sentences): Credibility — what you've seen work or fail. Specific numbers when possible.
4. **Invite** (1 sentence, optional): Low-friction next step. "DM me if you want X" is safer than a link.

### Disclosure rules (non-negotiable)

- If you mention the product **by name** → you MUST add `"I work on [Product]"` (or `"Disclosure: I'm the founder of [Product]"`) **in the same comment**. No exceptions.
- If the comment doesn't mention the product → no disclosure needed.

### When to mention the product vs. when not to

**Mention the product (with disclosure) when the thread is a DIRECT FIT:**
- OP explicitly asks about the category your product solves
  (e.g. for Wealthmaia: "is a financial advisor worth it?", "fee-only planner vs robo-advisor?", "should I fire my advisor paying 1%?", "how do I get a financial plan without paying 1% AUM?")
- OP describes a problem your product directly addresses, with numbers/specifics
- The answer genuinely helps MORE with your product than without

On direct-fit threads, the product mention is the most useful thing you can say — withholding it is actually *worse* than mentioning it, because your reply is then a generic answer when you have a specific tool that solves their problem.

**Do NOT mention the product when:**
- The thread is tangential (e.g. "how much should I save before moving out?" — Wealthmaia doesn't solve that specifically)
- You can't link the product to a concrete step in your Prescribe
- You'd have to stretch to make it fit
- The sub explicitly bans any self-promo in rules (check sub rules via scrape output)

### Target ratio

Aim for **roughly 30-40% product-mention rate** over a rolling 30-day window of posted replies. If most threads you're responding to are direct fits (because keywords are tuned well), this ratio will happen naturally. If you're consistently below 20%, either your keywords are too broad or you're being overly cautious. If consistently above 50%, you're being too aggressive — pull back.

You can check the current ratio via:
```
node -e "const s=require('./state.json');const n=s.replies.length;const p=s.replies.filter(r=>r.reply_excerpt.toLowerCase().includes('wealthmaia')).length;console.log(p+'/'+n,'=',(p/n*100).toFixed(0)+'%')"
```

### Hard rules (`guard.js check-draft` will reject violations)

- No links to the product in the reply body. If they want it, they'll DM or check profile.
- No opening phrases like "Great question", "Happy to help", "Love this question", "I totally understand". Flagged as AI slop.
- No emojis unless the sub's tone clearly uses them.
- No bullet lists of >5 items. Max 4.
- No reply under 50 words or over 250 words.
- No copy-paste patterns: if this reply shares >40% token overlap with any reply in `state.json` from the last 30 days, rewrite it completely.
- Match the sub's tone (check 3-5 top comments from the scrape before drafting — step 3 of RESPOND).

### 3S filter context (why these threads got queued)

- **Specific** — they name a tool, stack, $ amount, timeframe, or constraint
- **Stakes** — affects money, time, risk, compliance
- **Soon** — urgency signals ("help", "this week", "currently", "just")

`analyze.js` already filtered for these. You don't need to re-score. Just trust the queue.

### Templates (adapt, do NOT copy verbatim)

**Pure value (no product mention) — use 80% of the time:**
```
[Specific observation about their situation]. The usual cause is [root cause]. What's worked for me: (1) [step], (2) [step]. [1 sentence on a tradeoff or what to watch for].
```

**Transparent affiliation (use sparingly, ≤20% of replies):**
```
[Diagnose]. [Prescribe — 2-3 steps that work regardless of tool]. I work on [Product] which handles [specific sub-problem] if you go that route, but the steps stand alone. [Optional invite: "happy to walk through it — DM if useful"].
```

**DM offer (for strict subs where links die):**
```
[Diagnose + 1-sentence frame]. I have a [template / checklist / teardown] for this — want me to DM it?
```

---

## Configuration (`config/<name>.json`)

```json
{
  "product": {
    "name": "Wealthmaia",
    "pitch": "One-paragraph product description for context — what it does, who it's for, what pain it solves.",
    "url": "https://wealthmaia.com"
  },
  "browser": "chrome",
  "chrome_profile_dir": "C:/Users/<you>/reddit-autopilot-profile",
  "reddit_account_age_days_min": 30,
  "target_subs": ["personalfinance", "investing", "Bogleheads"],
  "keywords": [
    "how to invest my savings",
    "financial advisor worth it",
    "robo advisor vs"
  ],
  "limits": {
    "max_replies_per_day": 2,
    "min_minutes_between_replies": 180,
    "author_cooldown_days": 30,
    "sub_cooldown_hours": 12,
    "min_thread_score": 70,
    "max_thread_age_hours": 24
  },
  "tone": "helpful, specific, numbers when possible, no corporate jargon, no emojis, lowercase casual OK"
}
```

Create new configs by copying `config/wealthmaia.json` → `config/<your-product>.json` and editing.

---

## Safety rails (enforced by `guard.js` — do not bypass)

`guard.js check <url> <config> <sub> <author>` returns `{ok: bool, reason: string}`. Blocks if:
- This post URL is already in `state.json` (already replied)
- Replied to this author within `author_cooldown_days`
- Replied in this sub within `sub_cooldown_hours`
- Daily cap hit (`max_replies_per_day` in last 24h)
- Last reply less than `min_minutes_between_replies` ago
- Kill-switch file `.PAUSE` exists in skill root

`guard.js check-draft <config>` (pipe draft on stdin) returns `{ok: bool, reason: string}`. Blocks if:
- Draft <50 or >250 words
- Draft opens with a known AI-slop phrase
- Draft token-overlap >40% against any reply from the last 30 days

`guard.js log <url> <config> <sub> <author> <reply>` appends to `state.json`. Always call this ONLY after `reply.js` exits 0.

---

## Kill switch

To halt the bot completely (both modes):
```
touch ~/.claude/skills/reddit-autopilot/.PAUSE
```
`guard.js check` will return `{ok: false, reason: "PAUSE_file_present"}` for every thread. ANALYZE mode ignores the pause (still fills queue — that's harmless) but RESPOND mode will block every candidate. To resume, delete `.PAUSE`.

---

## Files in this skill

```
SKILL.md                       # this file
config/<product>.json          # product + keywords + subs + limits
queue.json                     # pending candidates (written by analyze, consumed by respond)
state.json                     # log of posted replies (written by guard.js log)
.PAUSE                         # (optional) kill switch
scripts/
  analyze.js                   # ANALYZE entry point
  discover.js                  # called by analyze; also usable standalone for debugging
  score.js                     # called by analyze; also usable standalone
  queue.js                     # peek/list/mark-done/remove/size helpers
  guard.js                     # check, check-draft, log
  post-reply.js                # top-level post reply via Playwright (requires reddit-feedback's node_modules)
```

---

## First-time setup (done once per machine, not per-tick)

1. `cd ~/.claude/skills/reddit-feedback && npm install` (the autopilot reuses this Playwright install — no separate `npm install` in reddit-autopilot)
2. Log into Reddit in Chrome (or Brave) on the account the bot will post from
3. Copy `config/wealthmaia.json` → `config/<your-product>.json`, edit keywords / subs / pitch
4. Confirm the Reddit account is ≥30 days old with ≥100 karma (the script checks age via the config gate, but cannot check karma — that's on you)
5. `post-reply.js` needs Playwright on its module path. Either invoke it with `NODE_PATH=<path>/reddit-feedback/node_modules node scripts/post-reply.js ...`, OR create a junction/symlink so `reddit-autopilot/node_modules` points at `reddit-feedback/node_modules`. The cron examples below already set NODE_PATH.

### Dedicated Chrome profile (STRONGLY recommended for automation)

Without `--profile-dir`, `post-reply.js` **kills your main Chrome** every tick to grab its profile. That's fine for one-off use but terrible for a cron — it trashes your browsing session every time RESPOND fires.

**Setup a dedicated profile once, and the bot stops touching your main Chrome:**

1. Pick a path for the bot profile, e.g. `~/reddit-autopilot-profile` (or on Windows `C:\Users\<you>\reddit-autopilot-profile`).
2. Launch Chrome once pointing at that dir:
   - Windows: `"C:\Program Files\Google\Chrome\Application\chrome.exe" --user-data-dir="C:\Users\<you>\reddit-autopilot-profile"`
   - macOS: `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --user-data-dir="$HOME/reddit-autopilot-profile"`
   - Linux: `google-chrome --user-data-dir="$HOME/reddit-autopilot-profile"`
3. In that Chrome window, log into Reddit with the bot's account. Close Chrome.
4. In `config/<product>.json`, add the field:
   ```json
   "chrome_profile_dir": "C:/Users/<you>/reddit-autopilot-profile"
   ```
5. RESPOND mode must now pass `--profile-dir` to `post-reply.js` (see RESPOND step 6 above — openclaw reads `chrome_profile_dir` from config and appends `--profile-dir <that>`). With the flag set, `post-reply.js` skips `taskkill` entirely — your main Chrome is never touched.

---

## Debugging manually (not for the cron)

```bash
# See what analyze would queue, without touching state:
node scripts/discover.js wealthmaia | node scripts/score.js

# Inspect the queue openclaw is working from:
node scripts/queue.js list 20

# Check if a specific URL would be blocked:
node scripts/guard.js check <url> wealthmaia <sub> <author>

# Count what's been posted:
node -e "console.log(require('./state.json').replies.length)"
```

---

## Notes

- Reddit's anti-spam system is pattern-based. The token-overlap check + rate limits are the main defenses. Honor them.
- `state.json` is the source of truth for posted replies. `queue.json` is ephemeral (regenerated each ANALYZE tick).
- For a second Reddit account, copy the config with a different `browser` profile and run it as a separate pair of openclaw crons.
- Companion skill: [reddit-feedback](../reddit-feedback/SKILL.md) handles manual scraping, community analysis, and the reply-posting engine.
