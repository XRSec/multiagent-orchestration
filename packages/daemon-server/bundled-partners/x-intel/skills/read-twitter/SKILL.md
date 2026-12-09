---
name: read-twitter
description: >-
  Extract X (Twitter) timelines and posts via `scripts/read_twitter.mjs` paired with the logged-in `ego-browser` session for high-signal intelligence clustering.
---

# Read Twitter Skill

Collect X (Twitter) timeline entries via `scripts/read_twitter.mjs` without mutating browser credentials or account state.

## Usage
1. Ensure the logged-in `ego-browser` session (`Profile 1: Cat`) is active and authenticated on `x.com`.
2. Run the bundled extractor script relative to this skill directory:
   - Quick sample: `node skills/read-twitter/scripts/read_twitter.mjs --count 50 --out ./twitter_feed.json`
   - Daily routine: `node skills/read-twitter/scripts/read_twitter.mjs --count 2000 --out ./twitter_feed.json`
3. If timeline auth or DOM checkpoints block extraction, inspect and recover the logged-in browser session via `ego-browser` before retrying.
4. Keep extracted JSON payloads under the active workspace directory and clean temporary artifacts via Node `fs.rmSync` or `SAFE_DELETE_BIN` (never `rm` or `rm -rf`).
