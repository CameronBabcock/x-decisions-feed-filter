# X Decisions Feed Filter

Browser extension for Chrome, Brave, Edge, and Firefox that scores posts on **X (Twitter)** in real time using **OpenAI's Decisions API (`POST /v1/decisions`, `gpt-6-luna`)** to collapse engagement bait, rage bait, clickbait, and manipulative slop — with optional automatic blocking, one-click Block + Undo, customizable prompts, and transparent score logs.

---

## Features

- **OpenAI Decisions API (`gpt-6-luna`)** — Runs directly from the extension's background worker with no local server needed. Evaluates each post across probabilistic `0%–100%` predicates in ~200–600 ms and caches results locally in IndexedDB.
- **Tuned for Real Bait & Slop, Not Jokes or Technical Writeups** — Distinguishes genuine engagement farming, outrage/drama farming, clickbait hype, blatant hollow AI-generated slop, and manipulative rhetoric from jokes, memes, shitposts, banter, image captions, and substantive engineering/technical posts (even if cleanly written or AI-assisted).
- **Three Score Bands (Configurable Thresholds)**
  - **`0% – 54%` (Clean):** Left untouched.
  - **`55% – 77%` (Flag):** Stays visible with an inline `AI flag` bar (`Block`, `Why`, `Keep`, `Bad post`).
  - **`78% – 100%` (Collapse & Auto-Block):** Collapses the post and optionally blocks the account on X, showing the post content in a toast with **Undo**.
- **Built-in Guardrails**
  - **Preserve substantive posts:** Downgrades collapse/auto-block to a gentle flag when a post also scores high on concrete substantive information.
  - **Follow & Allowlist protection:** Never auto-blocks your own account, accounts you follow (on by default), or allowlisted handles.
  - **One-Click Block + Undo:** Quick block button beside each post's `…` menu, plus a unified **Recent Account Blocks** log in Settings with 1-click **Unblock on X**.
- **Full Transparency & Custom Prompts**
  - **Recent AI Evaluations** log in Settings shows the last 50 scored posts (including clean posts, top signal %, and latency).
  - **Live Post Tester** lets you paste any tweet (and optional quoted post) to inspect `gpt-6-luna` scores before changing thresholds.
  - **Editable Rubric:** Customize any prompt or add your own custom predicate signals.
  - Optional local companion server mode (`http://127.0.0.1:8787`) if you prefer self-hosted scoring.

---

## Quick Start

### Option 1: Install from Releases (Fastest — no Node.js required)

1. Go to [**Releases**](https://github.com/CameronBabcock/x-decisions-feed-filter/releases/latest) and download:
   - `x-decisions-feed-filter-chrome.zip` (Chrome, Brave, Edge, Arc)
   - `x-decisions-feed-filter-firefox.zip` (Firefox)
2. Unzip the archive to a folder on your computer.
3. Load the unpacked extension:
   - **Chrome / Brave / Edge:** Open `chrome://extensions` (or `brave://extensions`), enable **Developer mode**, click **Load unpacked**, and select the unzipped folder.
   - **Firefox:** Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…**, and select `manifest.json` inside the unzipped folder.
4. Click the extension icon → **AI Settings** (or open **Settings → AI Feed Filter**).
5. Paste your **OpenAI API key** (`sk-...`), click **Save Key**, and click **Test Connection**.
6. Refresh `x.com` — you're live!

### Option 2: Build from Source

Requires **Node.js 18+**.

```bash
git clone https://github.com/CameronBabcock/x-decisions-feed-filter.git
cd x-decisions-feed-filter
npm install
npm run build
```

Then load the built folder in your browser:
- **Chrome / Brave / Edge:** `dist/chrome`
- **Firefox:** `dist/firefox`

Open **Settings → AI Feed Filter**, paste your OpenAI API key, click **Save Key** + **Test Connection**, and refresh `x.com`.

---

## Configuration Tips

- **Modes:** Switch anytime from the toolbar popup between **Paused**, **Observe** (shows scores inline on every post without collapsing or blocking), and **Collapse & Block**.
- **Disable middle Flag band:** If you only want Clean vs. Collapse/Auto-Block, set **Observe / Flag band** equal to **Collapse & Auto-block** (e.g. both `0.78`) in **Settings → AI Feed Filter → Probability Thresholds**.
- **Disable auto-blocking (collapse only):** Toggle off **Auto-block engagement bait & rage bait accounts on X** in the popup or Settings.

---

## Privacy & Security

- Your OpenAI API key is stored **only** in your browser's trusted `chrome.storage.local` — never bundled in code, never exposed to `x.com` page scripts, and never included in exported backups.
- Posts visible in your X feed are sent directly from the extension's background worker to `https://api.openai.com/v1/decisions` using your own key, and cached locally in IndexedDB to avoid redundant calls.

---

## Development & Verification

```bash
npm run build       # Build Chrome (dist/chrome) and Firefox (dist/firefox)
npm run check:all   # Run all unit & regression test suites
npm run lint        # Run ESLint + parser checks
npm run package     # Build release zip archives in dist/
```

---

## Credits & License

- Built on top of [X-Posed](https://github.com/xaitax/x-account-location-device) (MIT License) with one-click blocking inspired by [one-click-block-twitter](https://github.com/Kenny1291/one-click-block-twitter).
- Licensed under the [MIT License](https://opensource.org/licenses/MIT).
