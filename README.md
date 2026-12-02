# X Decisions Feed Filter

Browser extension for Chrome, Brave, Edge, and Firefox that scores posts on **X (Twitter)** in real time using **OpenAI's Decisions API (`gpt-6-luna`)**, **Google's Gemini Decisions API (`gemini-decision-1`, multimodal text + images)**, or **Hybrid Split Mode (OpenAI for text + Gemini for images/media)** to collapse engagement bait, rage bait, clickbait, and blatant AI slop — with optional automatic blocking, one-click Block + Undo, customizable prompts, and transparent score logs.

---

## Features

- **Choice of Cloud Decisions API (No Local Server Needed)**
  - **OpenAI Decisions API (`POST /v1/decisions`, `gpt-6-luna`):** Fast `0%–100%` probabilistic predicate scoring directly from the extension's background worker.
  - **Google Gemini Decisions API (`POST /v1beta/decisions`, `gemini-decision-1`):** Fast calibrated **multimodal** `noul` scoring with zero output tokens — inspects outer-post photos, video/GIF poster thumbnails, link-card previews, and quoted-post image context (with auto-`medium` resolution on textless image/screenshot posts) across 5 dedicated image-only skills (**AI-generated image/video slop**, **Image bait & fake screenshots**, **Watermark/casino/scam promo overlays**, **Hustle-bro quote cards & rage-bait charts**, and **Shock/gore/gross-out bait**), with automatic text-only fallback if an image cannot be fetched.
  - **Hybrid Split Mode (`gpt-6-luna` + `gemini-decision-1`):** Automatically routes text-only posts to OpenAI (`gpt-6-luna`) for lowest text latency and posts with images, video/GIF thumbnails, link-card previews, or quoted images to Google Gemini (`gemini-decision-1`, multimodal), applying each provider's own calibrated thresholds per post and sharing the local IndexedDB score cache across modes.
  - Separate calibrated default thresholds for OpenAI (`0.78` collapse / `0.55` flag) and Gemini (`0.66` collapse / `0.45` flag), cached locally in IndexedDB so the same post isn't scored twice.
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
  - **Recent AI Evaluations** log in Settings shows the last 50 scored posts (including clean posts, active model, multimodal badge, top signal %, and latency).
  - **Live Post Tester** lets you paste any tweet (and optional quoted post) to inspect live scores before changing thresholds.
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
4. Click the extension icon → **AI filter** (or open **Settings → AI Feed Filter**).
5. Pick your **Classification Provider**:
   - **OpenAI Decisions API (`gpt-6-luna`):** Paste your OpenAI API key (`sk-...`), click **Save Key**, and click **Test Connection**.
   - **Google Gemini Decisions API (`gemini-decision-1 · multimodal`):** Create a key at [Google AI Studio](https://aistudio.google.com/apikey), paste your Gemini API key (`AIza...`), click **Save Key**, and click **Test Connection**.
   - **Hybrid Split (`gpt-6-luna` text + `gemini-decision-1` media):** Save both your OpenAI key and Gemini key to route text-only posts to OpenAI and media posts to Gemini automatically.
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

Open **Settings → AI Feed Filter**, select OpenAI or Google Gemini Decisions API, paste your API key, click **Save Key** + **Test Connection**, and refresh `x.com`.

---

## Configuration Tips

- **Modes:** Switch anytime from the toolbar popup between **Paused**, **Observe** (shows scores inline on every post without collapsing or blocking), and **Collapse & Block**.
- **Multimodal images (Gemini):** Enabled by default when using Google Gemini Decisions API so memes and screenshots are judged in full visual context. Toggle **Analyze post images with Gemini (multimodal)** off in Settings if you prefer text-only scoring.
- **Disable middle Flag band:** If you only want Clean vs. Collapse/Auto-Block, set **Observe / Flag band** equal to **Collapse & Auto-block** (e.g. both `0.78`) in **Settings → AI Feed Filter → Probability Thresholds**.
- **Disable auto-blocking (collapse only):** Toggle off **Auto-block engagement bait & rage bait accounts on X** in the popup or Settings.

---

## Privacy & Security

- Your OpenAI and/or Google Gemini API keys are stored **only** in your browser's trusted `chrome.storage.local` — never bundled in code, never exposed to `x.com` page scripts, and never included in exported backups.
- Posts visible in your X feed are sent directly from the extension's background worker to your chosen provider (`https://api.openai.com/v1/decisions` or `https://generativelanguage.googleapis.com/v1beta/decisions`) using your own key, and cached locally in IndexedDB to avoid redundant calls.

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
