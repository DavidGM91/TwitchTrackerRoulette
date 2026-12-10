# Twitch Tracker Roulette

A static, zero-build-step web app (ready for **GitHub Pages**) that connects to any Twitch channel by name via anonymous read-only Twitch IRC (`wss://irc-ws.chat.twitch.tv:443`), tracks live events, stores everything in browser cookies, and lets you spin a weighted or equal-odds roulette wheel on a separate page—plus full **OBS Studio / Streamlabs** Browser Source overlay support.

## Tracked Categories

1. **Subs & Gift Subs** — Tracks regular subscriptions (`sub`), resubs (`resub`), **Prime subs** (`msg-param-sub-plan=Prime` and `primepaidupgrade`), **Founder ("firsts" emblem) subs & resubs** (`badges=founder/...` / `badge-info=founder/...`), paid upgrades (`giftpaidupgrade`, `anongiftpaidupgrade`), `extendsub`, single gift subs (`subgift`, `anonsubgift`), and community gift bombs (`submysterygift` / `anonsubmysterygift` without double-counting child `subgift` events).
2. **Bits Donated** — Tracks bits cheered (`PRIVMSG` with `bits` tag) and cumulative total per donor.
3. **Chat Characters** — Tracks chatters and cumulative character count across chat messages (supports `/me` action strips and Unicode code points).
4. **Viewer Time** — Tracks time viewers spend in the channel chat via Twitch IRC membership (`353` / `JOIN` / `PART`) and chat activity, stored as seconds and formatted as durations (`45s`, `12m 30s`, `1h 15m`).
5. **Chat Command (`!join`)** — Tracks viewers who enter via a customizable chat command (default `!join`), with an optional minimum watch time requirement in minutes (`Min watch (min)`) evaluated against Viewer Time and an option to hide or display pending viewers below the minimum.

## Features

- **Separate Roulette Page (`roulette.html`)** — Opens on its own page, waits for a click on the **ROLL** button in the center of the wheel, animates with decelerating wheel physics (with `prefers-reduced-motion` support and optional Web Audio sound effects), and highlights the selected winner.
- **Cloud Live OBS Sync (Optional, Zero URL Tokens)** — Expand **Cloud Live OBS Sync (Optional)** and click **Enable Cloud OBS Sync** to back your session with a Cloudflare SQLite Durable Object (`twitch-tracker-sync.davidgm91.workers.dev`). Your desktop browser tab stays open as the Twitch helper (protected by an anti-sleep Web Lock) and syncs entries, settings, and OBS spin chat announcements in real time via WebSocket—so OBS Browser Sources stay updated without re-copying URLs, cookie caps, or placing Twitch OAuth tokens inside OBS URLs.
- **Direct OBS Overlay Roulette + URL Data Transfer** — When Cloud Sync is off, each category card's **Open OBS Overlay** and 1-click **Copy OBS URL** buttons generate a snapshot OBS URL (`roulette.html?overlay=1&...&data=...`).
- **Optional Twitch Chat Messages (1-Click PKCE Sign-In)** — Expand **Twitch Chat Messages & Sign-In (Optional)** and click **Sign In with Twitch** (`user:write:chat`), using the built-in Public Twitch App Client ID (or supply your own Client ID under **Advanced** for self-hosted forks). OAuth tokens stay strictly in browser `localStorage` (unless you opt in to `#hash` URL transfer). Each message type (spin start, winner announcement, eligible `!join` confirmation, already-on-list reply, below-min watch time reply, sub thank-you, and bits thank-you) is individually opt-in and customizable.
- **Weighted vs. Equal Chances** — Switch between odds proportional to the category amount or equal probability for everyone, per category and directly on the roulette page.
- **Copy List & Manual Entry** — One-click clipboard copy on each category (with format choice: `Username: Amount` or usernames only), plus an expandable **+ Add entry manually** form on each category to add or top up missing viewers.
- **Reset with Confirmation Warning** — Per-category reset and global Reset All buttons protected by a confirmation modal dialog before clearing cookie data.
- **Hybrid Gzip + Cookie + `localStorage` Persistence** — Channel settings and leaderboards are compressed with native `gzip` (`CompressionStream` with LZW fallback), saved across chunked cookies (`document.cookie`, capped safely below HTTP header limits) for cross-tab compatibility and stored in full (without trimming) in compressed `localStorage`.
- **OBS Studio & Streamlabs Overlay Support** — Built-in **OBS / Streamlabs** setup modal generates transparent (or chroma key / dark glass) Browser Source URLs for either the Roulette Wheel or the Live Leaderboard Tracker.

## Deploying to GitHub Pages

1. Push this repository to GitHub.
2. Open **Settings → Pages** in your GitHub repository.
3. Under **Build and deployment**, choose **Deploy from a branch**, select `main` and `/ (root)`, and save.
4. Open your published GitHub Pages URL (`https://<username>.github.io/<repo>/`).

## Using as an OBS / Streamlabs Overlay

1. Open the dashboard and click **OBS / Streamlabs**.
2. Choose **Roulette Wheel** or **Live Tracker Leaderboard**, set **Transparent** background (or Chroma Key Green/Blue), and copy the generated URL.
3. In OBS Studio or Streamlabs Desktop, add a **Browser** source and paste the URL.
   - Right-click the Browser source → **Interact** to click the **ROLL** button in the middle of the wheel directly inside OBS.
   - Check **Control audio via OBS** in Browser source properties if you want wheel ticks and win fanfare routed to your stream mixer.
   - If you run the tracker dashboard in an external browser (e.g. Chrome) instead of an OBS Custom Dock, keep **Transfer current entries directly in URL** checked (or use **Copy OBS URL** on any category card)—this transfers entries plus your `spinStart`/`spinWinner` chat announcement settings (`&cm=...`) and `roomId`. To let the OBS Browser Source post chat messages too, either check **Include Twitch chat login in OBS URL** (uses a private `#ta=` URL fragment never sent over HTTP; click **Reconnect Twitch** or **Sign Out** to revoke it), or sign in once inside an **OBS Custom Browser Dock**.

## Local Development & Tests

Run the unit tests using Node.js (v20+ / v26):

```sh
node --test tests/*.test.js
```

To preview locally over HTTP (required for cookies, since browsers restrict `document.cookie` on `file://` URLs):

```sh
npx -y serve .
```

Or with Python:

```sh
python -m http.server 8080
```
