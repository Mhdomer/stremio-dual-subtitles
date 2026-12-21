(() => {
  'use strict';

  if (window.__dualsubInjected) return;
  window.__dualsubInjected = true;

  const clientId = 'c_' + Math.random().toString(36).slice(2, 10);

  const state = {
    cues: [],
    offsetSec: 0,
    fontSize: 22,
    visible: true,
    activeVideo: null,
    overlay: null,
    primaryEl: null,
    secondaryEl: null,
    toastEl: null,
    toastTimer: null,
    rafId: null,
    lastCueIdx: -2,
    subtitleMeta: null
  };

  const room = {
    active: false,
    code: '',
    serverUrl: '',
    lastVersion: 0,
    pollTimer: null,
    suppressUntil: 0,
    lastSubtitleKey: '',
    boundVideo: null,
    handlers: null
  };

  function parseTimeSec(raw) {
    const m = String(raw || '').trim().match(/^(\d+):(\d{2}):(\d{2})[,.](\d{1,3})$/);
    if (!m) return 0;
    const ms = Number(m[4].padEnd(3, '0'));
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + ms / 1000;
  }

  function stripHtmlTags(str) {
    return String(str || '')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .trim();
  }

  function parseDualSrt(srtText) {
    const blocks = String(srtText || '').replace(/\r\n/g, '\n').trim().split(/\n{2,}/);
    const cues = [];

    for (const block of blocks) {
      const lines = block.split('\n').map(l => l.trim()).filter(Boolean);
      const timeIdx = lines.findIndex(l => l.includes('-->'));
      if (timeIdx === -1) continue;

      const [startRaw, endRaw] = lines[timeIdx].split('-->').map(s => s.trim().split(/\s+/)[0]);
      const start = parseTimeSec(startRaw);
      const end = parseTimeSec(endRaw);
      if (end <= start) continue;

      const textLines = lines.slice(timeIdx + 1);
      if (textLines.length === 0) continue;

      let primary = '';
      let secondary = '';
      for (const line of textLines) {
        if (line.startsWith('\u203a') || line.includes('<font') || line.startsWith('<i>')) {
          const clean = stripHtmlTags(line).replace(/^\u203a\s*/, '');
          secondary = secondary ? `${secondary}\n${clean}` : clean;
        } else {
          const clean = stripHtmlTags(line);
          primary = primary ? `${primary}\n${clean}` : clean;
        }
      }

      if (primary || secondary) {
        cues.push({ start, end, primary, secondary });
      }
    }

    cues.sort((a, b) => a.start - b.start);
    return cues;
  }

  function findBestVideo() {
    const videos = Array.from(document.querySelectorAll('video'));
    if (videos.length === 0) return null;

    let best = null;
    let bestArea = -1;
    for (const v of videos) {
      const rect = v.getBoundingClientRect();
      const area = rect.width * rect.height;
      const bonus = !v.paused ? 1e9 : 0;
      if (area + bonus > bestArea) {
        bestArea = area + bonus;
        best = v;
      }
    }
    return best;
  }

  function ensureOverlay() {
    if (state.overlay) return state.overlay;

    const stale = document.getElementById('dualsub-overlay-root');
    if (stale && stale.parentElement) stale.parentElement.removeChild(stale);

    const container = document.createElement('div');
    container.id = 'dualsub-overlay-root';
    Object.assign(container.style, {
      position: 'fixed',
      left: '50%',
      bottom: '8%',
      transform: 'translateX(-50%)',
      zIndex: '2147483647',
      pointerEvents: 'none',
      textAlign: 'center',
      maxWidth: '88vw',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      gap: '4px',
      fontFamily: '"Noto Sans Arabic", "Segoe UI", system-ui, sans-serif'
    });

    const primary = document.createElement('div');
    primary.dir = 'rtl';
    Object.assign(primary.style, {
      color: '#ffffff',
      fontWeight: '700',
      lineHeight: '1.35',
      background: 'rgba(10, 12, 16, 0.72)',
      padding: '3px 10px',
      borderRadius: '4px',
      textShadow: '0 1px 3px rgba(0, 0, 0, 0.95)',
      whiteSpace: 'pre-wrap',
      display: 'none'
    });

    const secondary = document.createElement('div');
    secondary.dir = 'ltr';
    Object.assign(secondary.style, {
      color: '#cbd5e1',
      fontStyle: 'italic',
      fontWeight: '500',
      lineHeight: '1.3',
      background: 'rgba(10, 12, 16, 0.68)',
      padding: '2px 10px',
      borderRadius: '4px',
      textShadow: '0 1px 3px rgba(0, 0, 0, 0.95)',
      whiteSpace: 'pre-wrap',
      display: 'none'
    });

    const toast = document.createElement('div');
    Object.assign(toast.style, {
      position: 'fixed',
      top: '18px',
      right: '18px',
      zIndex: '2147483647',
      pointerEvents: 'none',
      background: 'rgba(17, 19, 23, 0.9)',
      color: '#e2e8f0',
      border: '1px solid #334155',
      padding: '6px 12px',
      borderRadius: '6px',
      fontSize: '13px',
      fontFamily: 'system-ui, sans-serif',
      display: 'none'
    });

    container.appendChild(primary);
    container.appendChild(secondary);

    const mountTarget = document.fullscreenElement || document.body || document.documentElement;
    mountTarget.appendChild(container);
    mountTarget.appendChild(toast);

    state.overlay = container;
    state.primaryEl = primary;
    state.secondaryEl = secondary;
    state.toastEl = toast;
    applyFontSize();
    return container;
  }

  function remountForFullscreen() {
    if (!state.overlay) return;
    const target = document.fullscreenElement || document.body || document.documentElement;
    if (state.overlay.parentElement !== target) {
      target.appendChild(state.overlay);
    }
    if (state.toastEl && state.toastEl.parentElement !== target) {
      target.appendChild(state.toastEl);
    }
  }

  function applyFontSize() {
    if (!state.primaryEl || !state.secondaryEl) return;
    state.primaryEl.style.fontSize = `${state.fontSize}px`;
    state.secondaryEl.style.fontSize = `${Math.max(12, Math.round(state.fontSize * 0.82))}px`;
  }

  function showToast(text) {
    ensureOverlay();
    state.toastEl.textContent = text;
    state.toastEl.style.display = 'block';
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      if (state.toastEl) state.toastEl.style.display = 'none';
    }, 1800);
  }

  function findActiveCueIndex(timeSec) {
    const cues = state.cues;
    let lo = 0;
    let hi = cues.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (timeSec < cues[mid].start) {
        hi = mid - 1;
      } else if (timeSec > cues[mid].end) {
        lo = mid + 1;
      } else {
        return mid;
      }
    }
    return -1;
  }

  function positionOverlayOverVideo() {
    if (!state.overlay) return;
    if (document.fullscreenElement) {
      state.overlay.style.left = '50%';
      state.overlay.style.bottom = '8%';
      state.overlay.style.top = '';
      state.overlay.style.transform = 'translateX(-50%)';
      return;
    }
    const v = state.activeVideo;
    if (!v) return;
    const rect = v.getBoundingClientRect();
    if (rect.width < 100 || rect.height < 60) return;

    const centerX = rect.left + rect.width / 2;
    const bottomOffset = Math.max(12, window.innerHeight - rect.bottom + Math.min(48, rect.height * 0.08));
    state.overlay.style.left = `${centerX}px`;
    state.overlay.style.bottom = `${bottomOffset}px`;
    state.overlay.style.maxWidth = `${Math.max(240, rect.width * 0.9)}px`;
  }

  function renderTick() {
    if (state.cues.length === 0) {
      state.rafId = null;
      return;
    }

    if (!state.activeVideo || !document.contains(state.activeVideo)) {
      state.activeVideo = findBestVideo();
    }

    if (state.activeVideo && state.overlay) {
      positionOverlayOverVideo();
      if (!state.visible) {
        state.primaryEl.style.display = 'none';
        state.secondaryEl.style.display = 'none';
      } else {
        const currentSec = state.activeVideo.currentTime - state.offsetSec;
        const idx = findActiveCueIndex(currentSec);
        if (idx !== state.lastCueIdx) {
          state.lastCueIdx = idx;
          if (idx === -1) {
            state.primaryEl.style.display = 'none';
            state.secondaryEl.style.display = 'none';
          } else {
            const cue = state.cues[idx];
            if (cue.primary) {
              state.primaryEl.textContent = cue.primary;
              state.primaryEl.style.display = 'block';
            } else {
              state.primaryEl.style.display = 'none';
            }
            if (cue.secondary) {
              state.secondaryEl.textContent = cue.secondary;
              state.secondaryEl.style.display = 'block';
            } else {
              state.secondaryEl.style.display = 'none';
            }
          }
        }
      }
    }

    state.rafId = window.requestAnimationFrame(renderTick);
  }

  function startLoop() {
    if (!state.rafId && state.cues.length > 0) {
      state.rafId = window.requestAnimationFrame(renderTick);
    }
  }

  function clearSubtitles() {
    state.cues = [];
    state.lastCueIdx = -2;
    if (state.rafId) {
      window.cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    if (state.primaryEl) state.primaryEl.style.display = 'none';
    if (state.secondaryEl) state.secondaryEl.style.display = 'none';
  }

  // Watch-Together room sync helpers
  function subtitleKeyOf(meta) {
    if (!meta || !meta.query) return '';
    return `${meta.query}|${meta.mediaType || 'movie'}|${meta.season || ''}|${meta.episode || ''}|${meta.releaseHint || ''}`;
  }

  function pushRoomState(extra = {}) {
    if (!room.active || !room.code || !room.serverUrl) return;
    const v = state.activeVideo || findBestVideo();
    const payload = {
      clientId,
      offsetSec: state.offsetSec,
      ...extra
    };
    if (v) {
      payload.playing = !v.paused;
      payload.currentTime = Number(v.currentTime || 0);
    }
    chrome.runtime.sendMessage(
      { type: 'ROOM_PUSH', serverUrl: room.serverUrl, code: room.code, payload },
      (res) => {
        if (res && res.ok && res.state && res.state.version) {
          room.lastVersion = Math.max(room.lastVersion, res.state.version);
        }
      }
    );
  }

  function detachRoomVideoListeners() {
    if (room.boundVideo && room.handlers) {
      room.boundVideo.removeEventListener('play', room.handlers.onPlay);
      room.boundVideo.removeEventListener('pause', room.handlers.onPause);
      room.boundVideo.removeEventListener('seeked', room.handlers.onSeeked);
    }
    room.boundVideo = null;
    room.handlers = null;
  }

  function attachRoomVideoListeners(video) {
    if (!video || room.boundVideo === video) return;
    detachRoomVideoListeners();
    const pushIfUser = () => {
      if (Date.now() < room.suppressUntil) return;
      pushRoomState();
    };
    const handlers = {
      onPlay: pushIfUser,
      onPause: pushIfUser,
      onSeeked: pushIfUser
    };
    video.addEventListener('play', handlers.onPlay);
    video.addEventListener('pause', handlers.onPause);
    video.addEventListener('seeked', handlers.onSeeked);
    room.boundVideo = video;
    room.handlers = handlers;
  }

  function applyRemoteRoomState(remote, serverTime) {
    if (!remote || !remote.version || remote.version <= room.lastVersion) return;
    room.lastVersion = remote.version;
    if (remote.updatedBy === clientId) return;

    const v = state.activeVideo || findBestVideo();
    if (v) {
      state.activeVideo = v;
      attachRoomVideoListeners(v);

      const elapsedSec = remote.playing && serverTime && remote.updatedAt
        ? Math.max(0, (serverTime - remote.updatedAt) / 1000)
        : 0;
      const targetTime = Number(remote.currentTime || 0) + elapsedSec;

      room.suppressUntil = Date.now() + 1300;
      if (Math.abs((v.currentTime || 0) - targetTime) > 1.5) {
        v.currentTime = targetTime;
      }
      if (remote.playing && v.paused) {
        const p = v.play();
        if (p && typeof p.catch === 'function') {
          p.catch(() => showToast(`Room ${room.code}: click play to sync`));
        }
      } else if (!remote.playing && !v.paused) {
        v.pause();
      }
    }

    if (typeof remote.offsetSec === 'number' && remote.offsetSec !== state.offsetSec) {
      state.offsetSec = remote.offsetSec;
      state.lastCueIdx = -2;
      showToast(`Room ${room.code} offset: ${state.offsetSec >= 0 ? '+' : ''}${state.offsetSec}s`);
    }

    const remoteSubKey = subtitleKeyOf(remote.subtitle);
    if (remoteSubKey && remoteSubKey !== room.lastSubtitleKey) {
      room.lastSubtitleKey = remoteSubKey;
      state.subtitleMeta = remote.subtitle;
      chrome.runtime.sendMessage(
        {
          type: 'FETCH_SRT',
          serverUrl: room.serverUrl,
          query: remote.subtitle.query,
          mediaType: remote.subtitle.mediaType,
          season: remote.subtitle.season,
          episode: remote.subtitle.episode,
          releaseHint: remote.subtitle.releaseHint || ''
        },
        (res) => {
          if (res && res.ok && res.srt) {
            const video = state.activeVideo || findBestVideo();
            if (video) {
              state.activeVideo = video;
              state.cues = parseDualSrt(res.srt);
              state.visible = true;
              state.lastCueIdx = -2;
              ensureOverlay();
              applyFontSize();
              startLoop();
              showToast(`Room ${room.code}: auto-loaded dual subs (${state.cues.length} cues)`);
            }
          }
        }
      );
    }
  }

  function startRoomSync(code, serverUrl) {
    stopRoomSync();
    room.active = true;
    room.code = String(code || '').toUpperCase().trim();
    room.serverUrl = String(serverUrl || '').replace(/\/+$/, '');
    room.lastVersion = 0;

    const v = state.activeVideo || findBestVideo();
    if (v) {
      state.activeVideo = v;
      attachRoomVideoListeners(v);
    }

    showToast(`Watch Together: Room ${room.code} connected`);

    const poll = () => {
      if (!room.active) return;
      const vid = state.activeVideo || findBestVideo();
      if (vid && !room.boundVideo) {
        state.activeVideo = vid;
        attachRoomVideoListeners(vid);
      }
      chrome.runtime.sendMessage(
        { type: 'ROOM_GET', serverUrl: room.serverUrl, code: room.code },
        (res) => {
          if (res && res.ok && res.state) {
            applyRemoteRoomState(res.state, res.serverTime);
          }
        }
      );
    };

    poll();
    room.pollTimer = setInterval(poll, 1200);
  }

  function stopRoomSync() {
    if (room.pollTimer) {
      clearInterval(room.pollTimer);
      room.pollTimer = null;
    }
    detachRoomVideoListeners();
    room.active = false;
    room.code = '';
    room.lastVersion = 0;
  }

  document.addEventListener('fullscreenchange', remountForFullscreen);

  document.addEventListener('keydown', (e) => {
    if (state.cues.length === 0 || !e.altKey) return;
    if (e.key === '[') {
      e.preventDefault();
      state.offsetSec = Math.round((state.offsetSec - 0.5) * 10) / 10;
      state.lastCueIdx = -2;
      showToast(`DualSub offset: ${state.offsetSec >= 0 ? '+' : ''}${state.offsetSec}s`);
      pushRoomState();
    } else if (e.key === ']') {
      e.preventDefault();
      state.offsetSec = Math.round((state.offsetSec + 0.5) * 10) / 10;
      state.lastCueIdx = -2;
      showToast(`DualSub offset: ${state.offsetSec >= 0 ? '+' : ''}${state.offsetSec}s`);
      pushRoomState();
    } else if (e.key === '0') {
      e.preventDefault();
      state.offsetSec = 0;
      state.lastCueIdx = -2;
      showToast('DualSub offset reset (0s)');
      pushRoomState();
    } else if (e.key === '\\') {
      e.preventDefault();
      state.visible = !state.visible;
      state.lastCueIdx = -2;
      showToast(state.visible ? 'DualSub: ON' : 'DualSub: OFF');
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return false;

    const isTopFrame = window === window.top;
    const hasVideo = Boolean(findBestVideo());

    if (msg.type === 'GET_STATE') {
      const payload = {
        hasVideo,
        cueCount: state.cues.length,
        offsetSec: state.offsetSec,
        fontSize: state.fontSize,
        visible: state.visible,
        roomCode: room.active ? room.code : ''
      };
      if (hasVideo || state.cues.length > 0 || room.active) {
        sendResponse(payload);
        return false;
      }
      if (isTopFrame) {
        setTimeout(() => sendResponse(payload), 150);
        return true;
      }
      return false;
    }

    if (msg.type === 'LOAD_SRT') {
      const video = findBestVideo();
      if (!video) {
        if (isTopFrame) {
          setTimeout(() => sendResponse({ ok: false, error: 'No HTML5 video found on this page' }), 150);
          return true;
        }
        return false;
      }
      state.activeVideo = video;
      state.cues = parseDualSrt(msg.srt);
      state.offsetSec = Number(msg.offsetSec || 0);
      if (msg.fontSize) state.fontSize = Number(msg.fontSize);
      state.visible = true;
      state.lastCueIdx = -2;
      if (msg.subtitleMeta) {
        state.subtitleMeta = msg.subtitleMeta;
        room.lastSubtitleKey = subtitleKeyOf(msg.subtitleMeta);
      }
      ensureOverlay();
      applyFontSize();
      startLoop();
      if (room.active && msg.subtitleMeta) {
        attachRoomVideoListeners(video);
        pushRoomState({ subtitle: msg.subtitleMeta });
      }
      showToast(`DualSub loaded (${state.cues.length} cues)`);
      sendResponse({ ok: true, cueCount: state.cues.length });
      return false;
    }

    if (msg.type === 'JOIN_ROOM') {
      const video = findBestVideo();
      if (!video) {
        if (isTopFrame) {
          setTimeout(() => sendResponse({ ok: false, error: 'Start/play the video first so the room can attach to the player.' }), 150);
          return true;
        }
        return false;
      }
      state.activeVideo = video;
      startRoomSync(msg.code, msg.serverUrl);
      if (msg.pushInitial && state.subtitleMeta) {
        pushRoomState({ subtitle: state.subtitleMeta });
      } else if (msg.pushInitial) {
        pushRoomState();
      }
      sendResponse({ ok: true, code: room.code });
      return false;
    }

    if (msg.type === 'LEAVE_ROOM') {
      if (room.active) {
        stopRoomSync();
        showToast('Watch Together: Left room');
        sendResponse({ ok: true });
        return false;
      }
      if (isTopFrame) {
        setTimeout(() => sendResponse({ ok: true }), 100);
        return true;
      }
      return false;
    }

    if (msg.type === 'SET_OFFSET') {
      state.offsetSec = Math.round(Number(msg.offsetSec || 0) * 10) / 10;
      state.lastCueIdx = -2;
      if (state.cues.length > 0 || room.active) {
        showToast(`DualSub offset: ${state.offsetSec >= 0 ? '+' : ''}${state.offsetSec}s`);
        pushRoomState();
        sendResponse({ ok: true, offsetSec: state.offsetSec });
        return false;
      }
      if (isTopFrame) {
        setTimeout(() => sendResponse({ ok: true, offsetSec: state.offsetSec }), 100);
        return true;
      }
      return false;
    }

    if (msg.type === 'SET_FONT_SIZE') {
      state.fontSize = Number(msg.fontSize || 22);
      applyFontSize();
      if (hasVideo || state.cues.length > 0) {
        sendResponse({ ok: true });
        return false;
      }
      if (isTopFrame) {
        setTimeout(() => sendResponse({ ok: true }), 100);
        return true;
      }
      return false;
    }

    if (msg.type === 'TOGGLE_VISIBLE') {
      state.visible = !state.visible;
      state.lastCueIdx = -2;
      if (state.cues.length > 0) {
        sendResponse({ ok: true, visible: state.visible });
        return false;
      }
      if (isTopFrame) {
        setTimeout(() => sendResponse({ ok: true, visible: state.visible }), 100);
        return true;
      }
      return false;
    }

    if (msg.type === 'CLEAR_SRT') {
      clearSubtitles();
      if (isTopFrame) {
        sendResponse({ ok: true });
      }
      return false;
    }

    return false;
  });
})();
