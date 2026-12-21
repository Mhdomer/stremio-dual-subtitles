# Watch Together & Streaming Optimization Guide

Practical setup options for watching movies, series, and anime together remotely at full quality (without Discord screen-share compression).

## 1. Universal Browser Extension Watch-Together Room
Works on WitAnime, HiAnime, Netflix, YouTube, Disney+, and any site with an HTML5 `<video>`:
1. Both of you install `integrations/browser-extension/` in Chrome/Brave/Edge (`chrome://extensions` -> Load unpacked).
2. Open the same movie or episode and click Play so the video player loads.
3. Person A opens **DualSub Overlay**, clicks **Load Dual Subtitles** (title and episode auto-detect on WitAnime, HiAnime, Netflix, etc.), then clicks **Create** under **Watch Together Room** (4-character code copies to clipboard).
4. Person B enters that 4-character code and clicks **Join**.
5. Play, pause, seek (>1.5s), subtitle selection, and subtitle offset (`Alt+[` / `Alt+]`) stay synchronized between both browsers.

### Enabling Global Cross-Instance Redis on Vercel (Recommended)
To make Watch-Together rooms and the shared subtitle cache (<50ms repeat hits across cold serverless instances) work globally on Vercel:
1. Open your Vercel project (`stremio-dual-subtitles`) -> **Storage** -> **Browse Marketplace** -> **Upstash Redis** (Free tier).
2. Connect the store to the project (`UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` or `KV_REST_API_URL` / `KV_REST_API_TOKEN` are injected automatically).
3. Redeploy once. `lib/persistence.js` detects the variables automatically and compresses cached SRTs with `pako`.

## 2. Jellyfin SyncPlay (Best for Downloaded Libraries)
- Jellyfin (`:8096`) includes native **SyncPlay** with automatic per-client transcoding so neither viewer buffers.
- Share Jellyfin with your partner via **Tailscale Node Sharing** (shares only that machine, no port forwarding) or a Cloudflare Tunnel.
- Sidecar `.ara.ind.srt` files created by `dualsub -V <video>` or your torrent completion hook appear natively on every TV, phone, and browser client.
- Optional: install Jellyfin's **Intro Skipper** plugin and **Jellyseerr** so she can request movies/anime from her phone.

## 3. Stremio + Multi-IP Debrid
- Install the 24/7 Dual Subtitles addon on both Stremio accounts:
  `https://stremio-dual-subtitles-one.vercel.app/ara%7Cind/manifest.json`
- **Multi-IP Warning:** Real-Debrid bans simultaneous streams from two different IPs. When watching from two separate networks at the same time, use **TorBox** (supports concurrent multi-IP streaming) or separate accounts.
- For synced playback on Stremio: use **Syncplay** (with external `mpv`/VLC on desktop) or **Peario**.
