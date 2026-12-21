# DualSub Browser Extension (Chrome / Brave / Firefox)

Overlays synced Arabic + Indonesian dual subtitles on any HTML5 `<video>` element (Netflix, YouTube, Disney+, anime sites, Watch2Gether, etc.) using your DualSub server's `/api/get-srt` endpoint.

## Install (Chrome / Brave / Edge)
1. Open `chrome://extensions` (or `brave://extensions`).
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select this folder (`integrations/browser-extension`).

## Install (Firefox)
1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on...** and select `manifest.json` in this folder.

## Usage
1. Open any streaming page with a video playing.
2. Click the **DualSub Overlay** toolbar icon.
3. Set **DualSub Server URL** to your Tailscale URL (`https://cashyos.taileb2005.ts.net:7443`) or your public Vercel/Render URL.
4. Confirm the title (and Season/Episode for series) and click **Load Dual Subtitles**.
5. Adjust timing on the fly without leaving fullscreen:
   - `Alt+[` : shift `-0.5s`
   - `Alt+]` : shift `+0.5s`
   - `Alt+0` : reset offset
   - `Alt+\` : toggle overlay on/off
