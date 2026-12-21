'use strict';

const DEFAULT_SERVER = 'https://stremio-dual-subtitles-one.vercel.app';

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
  clearBtn: document.getElementById('clearBtn')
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

function cleanTabTitle(title) {
  return String(title || '')
    .replace(/\s*[-|]\s*(Netflix|YouTube|Disney\+|Prime Video|Crunchyroll|HiAnime|Stremio|Plex|Jellyfin).*$/i, '')
    .replace(/^Watch\s+/i, '')
    .replace(/\s+online.*$/i, '')
    .trim();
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
    // Some cross-origin/restricted subframes reject injection; ignore and let accessible frames respond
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

function renderOffset() {
  el.offsetVal.textContent = `${currentOffset >= 0 ? '+' : ''}${currentOffset.toFixed(1)}s`;
}

async function init() {
  const saved = await chrome.storage.local.get([
    'serverUrl', 'lastQuery', 'lastType', 'lastSeason', 'lastEpisode', 'fontSize'
  ]);
  el.serverUrl.value = saved.serverUrl || DEFAULT_SERVER;
  el.mediaType.value = saved.lastType || 'movie';
  el.season.value = saved.lastSeason != null ? saved.lastSeason : '';
  el.episode.value = saved.lastEpisode || '1';
  el.fontSize.value = saved.fontSize || '22';
  el.fontVal.textContent = `${el.fontSize.value}px`;
  updateSeriesVisibility();

  const tab = await getActiveTab();
  const guessed = tab ? cleanTabTitle(tab.title) : '';
  el.query.value = guessed || saved.lastQuery || '';

  try {
    const tabState = await sendToTab({ type: 'GET_STATE' });
    if (tabState) {
      currentOffset = Number(tabState.offsetSec || 0);
      renderOffset();
      if (tabState.cueCount > 0) {
        setStatus(`Active overlay: ${tabState.cueCount} cues loaded.`, 'ok');
      }
    }
  } catch (_err) {
    // Content script not reachable on chrome:// or extension pages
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
    const fetched = await new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(
        { type: 'FETCH_SRT', serverUrl, query, mediaType, season, episode, releaseHint },
        (res) => {
          if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
          else resolve(res);
        }
      );
    });

    if (!fetched || !fetched.ok) {
      setStatus(fetched ? fetched.error : 'Failed to fetch subtitles', 'err');
      return;
    }

    const loaded = await sendToTab({
      type: 'LOAD_SRT',
      srt: fetched.srt,
      offsetSec: currentOffset,
      fontSize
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
