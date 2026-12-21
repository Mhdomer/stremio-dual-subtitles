'use strict';

const DEFAULT_SERVER = 'https://stremio-dual-subtitles-one.vercel.app';

function detectMediaFromPage(rawTitle, rawUrl = '') {
  const titleStr = String(rawTitle || '').trim();
  const urlStr = String(rawUrl || '').trim();
  const combined = `${titleStr} ${decodeURIComponent(urlStr.replace(/\+/g, ' '))}`;

  let mediaType = 'movie';
  let season = '';
  let episode = '';

  // 1. S01E05 / 1x05 / Season 1 Episode 5
  const seMatch = combined.match(/\bS0*(\d{1,2})[\s.:_-]*E0*(\d{1,4})\b/i)
    || combined.match(/\bSeason[\s._-]*0*(\d{1,2})[\s,._:-]*(?:Episode|Ep)[\s._-]*0*(\d{1,4})\b/i)
    || combined.match(/\b0*(\d{1,2})x0*(\d{1,4})\b/i);

  if (seMatch) {
    mediaType = 'series';
    season = seMatch[1];
    episode = seMatch[2];
  } else {
    // 2. Absolute anime episode: WitAnime "الحلقة 1180", HiAnime/Crunchyroll "Episode 1180" / "Ep 1180"
    const absMatch = titleStr.match(/(?:الحلقة|حلقة|Episode|Ep\.?)\s*[-:#]?\s*0*(\d{1,4})\b/i)
      || decodeURIComponent(urlStr).match(/(?:الحلقة|episode|ep)[-_/\s]+0*(\d{1,4})\b/i);
    if (absMatch) {
      mediaType = 'series';
      season = '';
      episode = absMatch[1];
    }
  }

  let cleanTitle = titleStr
    .replace(/\s*[-|•]\s*(Netflix|YouTube|Disney\+|Prime Video|Crunchyroll|HiAnime|AniWatch|9anime|WitAnime|Anime4up|AnimeLek|Stremio|Plex|Jellyfin|Watch Online).*$/i, '')
    .replace(/^(?:Watch|مشاهدة|تشاهد الآن)\s+/i, '')
    .replace(/^(?:انمي|أنمي|مسلسل|فيلم)\s+/i, '')
    .replace(/\bS0*\d{1,2}[\s.:_-]*E0*\d{1,4}\b.*$/i, '')
    .replace(/\bSeason[\s._-]*0*\d{1,2}.*$/i, '')
    .replace(/(?:الحلقة|حلقة|Episode|Ep\.?)\s*[-:#]?\s*0*\d{1,4}.*$/i, '')
    .replace(/(?:مترجمة|مترجم|اون لاين|أون لاين|كاملة|بجودة عالية).*$/i, '')
    .replace(/\s+online.*$/i, '')
    .replace(/[-|:]+$/, '')
    .trim();

  // Fallback to URL slug when page title is generic (e.g. Arabic site wrapper)
  if (!cleanTitle && urlStr) {
    try {
      const slug = decodeURIComponent(new URL(urlStr).pathname)
        .replace(/^\/(?:episode|watch|anime|movie|series)\//i, '')
        .replace(/(?:الحلقة|episode|ep)[-_/\s]*\d+.*$/i, '')
        .replace(/[-_/]+/g, ' ')
        .trim();
      if (slug) cleanTitle = slug;
    } catch (_e) {}
  }

  return { title: cleanTitle, mediaType, season, episode };
}

// Allow Node unit tests to import detectMediaFromPage cleanly
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { detectMediaFromPage };
}

if (typeof document !== 'undefined') {
  const el = {
    serverUrl: document.getElementById('serverUrl'),
    query: document.getElementById('query'),
    mediaType: document.getElementById('mediaType'),
    season: document.getElementById('season'),
    episode: document.getElementById('episode'),
    seasonWrap: document.getElementById('seasonWrap'),
    episodeWrap: document.getElementById('episodeWrap'),
    releaseHint: document.getElementById('releaseHint'),
    loadBtn: document.getElementById('loadBtn'),
    status: document.getElementById('status'),
    offsetVal: document.getElementById('offsetVal'),
    resetOffset: document.getElementById('resetOffset'),
    fontSize: document.getElementById('fontSize'),
    fontVal: document.getElementById('fontVal'),
    toggleBtn: document.getElementById('toggleBtn'),
    clearBtn: document.getElementById('clearBtn'),
    roomCode: document.getElementById('roomCode'),
    roomBadge: document.getElementById('roomBadge'),
    createRoomBtn: document.getElementById('createRoomBtn'),
    joinRoomBtn: document.getElementById('joinRoomBtn'),
    leaveRoomBtn: document.getElementById('leaveRoomBtn')
  };

  let currentOffset = 0;

  function setStatus(text, kind = '') {
    el.status.textContent = text;
    el.status.className = kind ? `status ${kind}` : 'status';
  }

  function updateSeriesVisibility() {
    const isSeries = el.mediaType.value === 'series';
    el.seasonWrap.classList.toggle('hidden', !isSeries);
    el.episodeWrap.classList.toggle('hidden', !isSeries);
  }

  function setRoomUI(code) {
    if (code) {
      el.roomCode.value = code;
      el.roomBadge.textContent = `SYNCED: ${code}`;
      el.roomBadge.classList.remove('hidden');
      el.leaveRoomBtn.classList.remove('hidden');
    } else {
      el.roomBadge.textContent = '';
      el.roomBadge.classList.add('hidden');
      el.leaveRoomBtn.classList.add('hidden');
    }
  }

  async function getActiveTab() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs[0] || null;
  }

  async function ensureContentScriptInjected(tabId) {
    if (!chrome.scripting || !chrome.scripting.executeScript) return;
    try {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: ['content.js']
      });
    } catch (_err) {
      // Restricted cross-origin subframes reject injection; accessible frames still succeed
    }
  }

  async function sendToTab(message, { autoInject = false } = {}) {
    const tab = await getActiveTab();
    if (!tab || !tab.id) throw new Error('No active browser tab');

    const sendOnce = () => new Promise((resolve, reject) => {
      chrome.tabs.sendMessage(tab.id, message, (res) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else {
          resolve(res);
        }
      });
    });

    if (autoInject) {
      await ensureContentScriptInjected(tab.id);
    }

    try {
      return await sendOnce();
    } catch (err) {
      if (String(err.message || '').includes('Receiving end does not exist')) {
        await ensureContentScriptInjected(tab.id);
        return await sendOnce();
      }
      throw err;
    }
  }

  function sendToBg(message) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(message, (res) => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(res);
      });
    });
  }

  function renderOffset() {
    el.offsetVal.textContent = `${currentOffset >= 0 ? '+' : ''}${currentOffset.toFixed(1)}s`;
  }

  async function init() {
    const saved = await chrome.storage.local.get([
      'serverUrl', 'lastQuery', 'lastType', 'lastSeason', 'lastEpisode', 'fontSize', 'lastRoomCode'
    ]);
    el.serverUrl.value = saved.serverUrl || DEFAULT_SERVER;
    el.fontSize.value = saved.fontSize || '22';
    el.fontVal.textContent = `${el.fontSize.value}px`;
    if (saved.lastRoomCode) el.roomCode.value = saved.lastRoomCode;

    const tab = await getActiveTab();
    const detected = tab ? detectMediaFromPage(tab.title, tab.url) : { title: '', mediaType: 'movie', season: '', episode: '' };

    if (detected.title) {
      el.query.value = detected.title;
      el.mediaType.value = detected.mediaType;
      el.season.value = detected.season;
      el.episode.value = detected.episode || '1';
    } else {
      el.query.value = saved.lastQuery || '';
      el.mediaType.value = saved.lastType || 'movie';
      el.season.value = saved.lastSeason != null ? saved.lastSeason : '';
      el.episode.value = saved.lastEpisode || '1';
    }
    updateSeriesVisibility();

    try {
      const tabState = await sendToTab({ type: 'GET_STATE' });
      if (tabState) {
        currentOffset = Number(tabState.offsetSec || 0);
        renderOffset();
        if (tabState.roomCode) setRoomUI(tabState.roomCode);
        if (tabState.cueCount > 0) {
          setStatus(`Active overlay: ${tabState.cueCount} cues loaded.`, 'ok');
        }
      }
    } catch (_err) {
      // Content script not yet injected
    }
  }

  el.mediaType.addEventListener('change', updateSeriesVisibility);

  el.loadBtn.addEventListener('click', async () => {
    const serverUrl = el.serverUrl.value.trim();
    const query = el.query.value.trim();
    const mediaType = el.mediaType.value;
    const season = el.season.value.trim();
    const episode = el.episode.value.trim();
    const releaseHint = el.releaseHint.value.trim();
    const fontSize = Number(el.fontSize.value || 22);

    if (!serverUrl || !query) {
      setStatus('Enter both Server URL and a movie/show title.', 'err');
      return;
    }

    await chrome.storage.local.set({
      serverUrl,
      lastQuery: query,
      lastType: mediaType,
      lastSeason: season,
      lastEpisode: episode,
      fontSize
    });

    el.loadBtn.disabled = true;
    setStatus('Fetching synced Arabic + Indonesian subtitles...');

    try {
      const fetched = await sendToBg({
        type: 'FETCH_SRT',
        serverUrl,
        query,
        mediaType,
        season,
        episode,
        releaseHint
      });

      if (!fetched || !fetched.ok) {
        setStatus(fetched ? fetched.error : 'Failed to fetch subtitles', 'err');
        return;
      }

      const loaded = await sendToTab({
        type: 'LOAD_SRT',
        srt: fetched.srt,
        offsetSec: currentOffset,
        fontSize,
        subtitleMeta: { query, mediaType, season, episode, releaseHint }
      }, { autoInject: true });

      if (loaded && loaded.ok) {
        setStatus(`Loaded ${loaded.cueCount} cues (${fetched.provider}).`, 'ok');
      } else {
        setStatus(loaded && loaded.error ? loaded.error : 'No video element found on this page.', 'err');
      }
    } catch (err) {
      setStatus(err.message || 'Could not reach page video.', 'err');
    } finally {
      el.loadBtn.disabled = false;
    }
  });

  el.createRoomBtn.addEventListener('click', async () => {
    const serverUrl = el.serverUrl.value.trim();
    if (!serverUrl) {
      setStatus('Enter DualSub Server URL first.', 'err');
      return;
    }
    await chrome.storage.local.set({ serverUrl });
    setStatus('Creating Watch Together room...');
    try {
      const created = await sendToBg({ type: 'ROOM_CREATE', serverUrl });
      if (!created || !created.ok || !created.code) {
        setStatus(created && created.error ? created.error : 'Failed to create room.', 'err');
        return;
      }
      const joined = await sendToTab({
        type: 'JOIN_ROOM',
        code: created.code,
        serverUrl,
        pushInitial: true
      }, { autoInject: true });

      if (joined && joined.ok) {
        setRoomUI(created.code);
        await chrome.storage.local.set({ lastRoomCode: created.code });
        if (navigator.clipboard) {
          navigator.clipboard.writeText(created.code).catch(() => {});
        }
        setStatus(`Room ${created.code} active (code copied! Share with your partner).`, 'ok');
      } else {
        setStatus(joined && joined.error ? joined.error : 'Could not attach room to video.', 'err');
      }
    } catch (err) {
      setStatus(err.message || 'Room creation failed.', 'err');
    }
  });

  el.joinRoomBtn.addEventListener('click', async () => {
    const serverUrl = el.serverUrl.value.trim();
    const code = el.roomCode.value.trim().toUpperCase();
    if (!serverUrl || code.length < 4) {
      setStatus('Enter a valid 4-character room code.', 'err');
      return;
    }
    await chrome.storage.local.set({ serverUrl, lastRoomCode: code });
    setStatus(`Joining room ${code}...`);
    try {
      const check = await sendToBg({ type: 'ROOM_GET', serverUrl, code });
      if (!check || !check.ok) {
        setStatus(check && check.error ? check.error : 'Room not found.', 'err');
        return;
      }
      const joined = await sendToTab({
        type: 'JOIN_ROOM',
        code,
        serverUrl,
        pushInitial: false
      }, { autoInject: true });
      if (joined && joined.ok) {
        setRoomUI(code);
        setStatus(`Joined Watch Together room ${code}.`, 'ok');
      } else {
        setStatus(joined && joined.error ? joined.error : 'Start the video before joining.', 'err');
      }
    } catch (err) {
      setStatus(err.message || 'Could not join room.', 'err');
    }
  });

  el.leaveRoomBtn.addEventListener('click', async () => {
    try {
      await sendToTab({ type: 'LEAVE_ROOM' });
      setRoomUI('');
      setStatus('Left Watch Together room.');
    } catch (_e) {
      setRoomUI('');
    }
  });

  document.querySelectorAll('[data-delta]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      currentOffset = Math.round((currentOffset + Number(btn.dataset.delta)) * 10) / 10;
      renderOffset();
      try {
        await sendToTab({ type: 'SET_OFFSET', offsetSec: currentOffset });
      } catch (_e) {}
    });
  });

  el.resetOffset.addEventListener('click', async () => {
    currentOffset = 0;
    renderOffset();
    try {
      await sendToTab({ type: 'SET_OFFSET', offsetSec: 0 });
    } catch (_e) {}
  });

  el.fontSize.addEventListener('input', async () => {
    el.fontVal.textContent = `${el.fontSize.value}px`;
    await chrome.storage.local.set({ fontSize: el.fontSize.value });
    try {
      await sendToTab({ type: 'SET_FONT_SIZE', fontSize: Number(el.fontSize.value) });
    } catch (_e) {}
  });

  el.toggleBtn.addEventListener('click', async () => {
    try {
      const res = await sendToTab({ type: 'TOGGLE_VISIBLE' });
      if (res && res.ok) {
        setStatus(res.visible ? 'Subtitles visible.' : 'Subtitles hidden.');
      }
    } catch (_e) {}
  });

  el.clearBtn.addEventListener('click', async () => {
    try {
      await sendToTab({ type: 'CLEAR_SRT' });
      setStatus('Overlay cleared.');
    } catch (_e) {}
  });

  init();
}
