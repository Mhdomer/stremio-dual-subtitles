'use strict';

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  if (msg.type === 'FETCH_SRT') {
    (async () => {
      try {
        const base = String(msg.serverUrl || '').replace(/\/+$/, '');
        if (!base) {
          sendResponse({ ok: false, error: 'Server URL is required' });
          return;
        }

        const params = new URLSearchParams();
        params.set('q', msg.query || '');
        params.set('type', msg.mediaType === 'series' ? 'series' : 'movie');
        if (msg.mediaType === 'series') {
          if (msg.season) params.set('s', String(msg.season));
          if (msg.episode) params.set('e', String(msg.episode));
        }
        if (msg.releaseHint) params.set('release', msg.releaseHint);

        const url = `${base}/api/get-srt?${params.toString()}`;
        const res = await fetch(url, { method: 'GET', cache: 'no-store' });
        const text = await res.text();

        if (!res.ok) {
          sendResponse({ ok: false, error: text || `HTTP ${res.status}` });
          return;
        }

        const provider = res.headers.get('X-DualSub-Provider') || 'dualsub';
        sendResponse({ ok: true, srt: text, provider });
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : 'Network request failed' });
      }
    })();
    return true;
  }

  if (msg.type === 'ROOM_CREATE') {
    (async () => {
      try {
        const base = String(msg.serverUrl || '').replace(/\/+$/, '');
        const res = await fetch(`${base}/api/room`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clientId: msg.clientId || 'host' }),
          cache: 'no-store'
        });
        const data = await res.json();
        sendResponse(data);
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : 'Failed to create room' });
      }
    })();
    return true;
  }

  if (msg.type === 'ROOM_GET') {
    (async () => {
      try {
        const base = String(msg.serverUrl || '').replace(/\/+$/, '');
        const code = encodeURIComponent(String(msg.code || '').toUpperCase().trim());
        const res = await fetch(`${base}/api/room/${code}`, { method: 'GET', cache: 'no-store' });
        const data = await res.json();
        sendResponse(data);
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : 'Failed to poll room' });
      }
    })();
    return true;
  }

  if (msg.type === 'ROOM_PUSH') {
    (async () => {
      try {
        const base = String(msg.serverUrl || '').replace(/\/+$/, '');
        const code = encodeURIComponent(String(msg.code || '').toUpperCase().trim());
        const res = await fetch(`${base}/api/room/${code}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(msg.payload || {}),
          cache: 'no-store'
        });
        const data = await res.json();
        sendResponse(data);
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : 'Failed to push room state' });
      }
    })();
    return true;
  }

  return false;
});
