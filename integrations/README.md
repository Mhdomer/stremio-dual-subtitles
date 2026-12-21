# Multi-Platform Setup Guide

This repository powers Arabic + Indonesian dual subtitles across Stremio, web streaming sites, Jellyfin/Plex, and mpv from one shared engine (`lib/subdlProvider.js` + `lib/syncEngine.js`).

## 1. 24/7 Public Hosting (No Tailscale Needed)

Deploying gives you a permanent HTTPS URL so Stremio and the browser extension work on any phone, TV, or laptop even when your PC is off.

### Option A: Render (Recommended for always-warm cache and no 10s serverless timeout)
1. Push this repo to GitHub (`Mhdomer/stremio-dual-subtitles`).
2. In Render Dashboard, click **New + -> Blueprint** and select this repo (`render.yaml` is preconfigured).
3. Add environment variable `SUBDL_API_KEY` and deploy.
4. Install in Stremio using: `https://<your-service>.onrender.com/ara%7Cind/manifest.json`.

### Option B: Vercel
1. In Vercel Dashboard, click **Add New -> Project** and import `Mhdomer/stremio-dual-subtitles` (`vercel.json` is preconfigured).
2. Add environment variable `SUBDL_API_KEY` in Project Settings -> Environment Variables and deploy.
3. Install in Stremio using: `https://<your-app>.vercel.app/ara%7Cind/manifest.json`.

## 2. Browser Extension (Netflix, YouTube, Disney+, Anime, Watch-Together)
- Location: `integrations/browser-extension/`
- Load unpacked in `chrome://extensions` (Chrome/Brave/Edge) or `about:debugging` (Firefox).
- Point **DualSub Server URL** to your Tailscale URL or your Render/Vercel URL.
- In-video hotkeys: `Alt+[` (`-0.5s`), `Alt+]` (`+0.5s`), `Alt+0` (reset), `Alt+\` (toggle).

## 3. Jellyfin & Plex Auto-Sidecar Watcher (`dualsub`)
- Batch scan an existing library folder:
  ```bash
  dualsub --folder "/path/to/Media/Movies"
  ```
- Continuously watch a folder for newly downloaded movies/episodes (fetches SubDL dual subs, runs `ffsubsync` against audio, writes `<video>.ara.ind.srt` sidecars):
  ```bash
  dualsub --watch "/path/to/Media"
  ```
- Both Jellyfin (including SyncPlay) and Plex automatically expose `.ara.ind.srt` sidecar subtitles to all clients.

## 4. mpv 1-Hotkey Plugin (`Ctrl+Shift+D`)
- Location: `integrations/mpv/dualsub.lua`
- Symlink into `~/.config/mpv/scripts/dualsub.lua`.
- Press `Ctrl+Shift+D` while playing any local video to fetch, waveform-sync via `ffsubsync`, and auto-load the dual `.srt` track without pausing playback.
