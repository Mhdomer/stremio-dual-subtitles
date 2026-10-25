'use strict';

const axios = require('axios');
const AdmZip = require('adm-zip');

const SUBDL_API_KEY = process.env.SUBDL_API_KEY || '';

function formatAssTime(t) {
  const [h, m, s] = t.split(':');
  const [sec, ms] = (s || '0.0').split('.');
  const padH = String(h || 0).padStart(2, '0');
  const padM = String(m || 0).padStart(2, '0');
  const padS = String(sec || 0).padStart(2, '0');
  const padMs = (String(ms || 0) + '00').slice(0, 3);
  return `${padH}:${padM}:${padS},${padMs}`;
}

function assToSrt(assText) {
  const lines = assText.split(/\r?\n/);
  const cues = [];
  let index = 1;
  for (const line of lines) {
    if (line.startsWith('Dialogue:')) {
      const parts = line.substring(9).split(',');
      if (parts.length >= 10) {
        const start = formatAssTime(parts[1].trim());
        const end = formatAssTime(parts[2].trim());
        const text = parts.slice(9).join(',').replace(/\\N/g, '\n').replace(/\{[^}]+\}/g, '').trim();
        if (text) {
          cues.push(`${index++}\n${start} --> ${end}\n${text}\n`);
        }
      }
    }
  }
  return cues.join('\n');
}

async function extractSrtFromZipUrl(zipUrl) {
  const fullUrl = zipUrl.startsWith('http') ? zipUrl : `https://dl.subdl.com${zipUrl}`;
  const resp = await axios.get(fullUrl, { responseType: 'arraybuffer', timeout: 15000 });
  const zip = new AdmZip(Buffer.from(resp.data));
  const entries = zip.getEntries();

  // Prefer .srt first
  let srtEntry = entries.find(e => e.entryName.toLowerCase().endsWith('.srt'));
  if (srtEntry) {
    return srtEntry.getData().toString('utf8');
  }

  // Fallback to .ass and convert
  let assEntry = entries.find(e => e.entryName.toLowerCase().endsWith('.ass'));
  if (assEntry) {
    const assText = assEntry.getData().toString('utf8');
    return assToSrt(assText);
  }

  return null;
}

async function searchSubDL(imdbId, type = 'movie', season = null, episode = null) {
  const cleanId = String(imdbId).replace(/^tt/, '');
  let apiUrl = `https://api.subdl.com/api/v1/subtitles?api_key=${SUBDL_API_KEY}&imdb_id=tt${cleanId}&languages=ar,id`;

  if (type === 'series' && season && episode) {
    apiUrl += `&season=${season}&episode=${episode}`;
  }

  const res = await axios.get(apiUrl, { timeout: 12000 });
  if (!res.data || !res.data.status || !Array.isArray(res.data.subtitles)) {
    return { arabicSubs: [], indonesianSubs: [] };
  }

  const arabicSubs = res.data.subtitles.filter(s => s.lang === 'Arabic');
  const indonesianSubs = res.data.subtitles.filter(s => s.lang === 'Indonesian');

  return { arabicSubs, indonesianSubs };
}

async function fetchSubDLDualSubtitles(imdbId, type = 'movie', season = null, episode = null) {
  try {
    const { arabicSubs, indonesianSubs } = await searchSubDL(imdbId, type, season, episode);

    if (arabicSubs.length === 0 || indonesianSubs.length === 0) {
      return null;
    }

    // Download first available Arabic and Indonesian subtitles
    let arabicText = null;
    for (const sub of arabicSubs.slice(0, 3)) {
      try {
        arabicText = await extractSrtFromZipUrl(sub.url);
        if (arabicText) break;
      } catch (e) {}
    }

    let indonesianText = null;
    for (const sub of indonesianSubs.slice(0, 3)) {
      try {
        indonesianText = await extractSrtFromZipUrl(sub.url);
        if (indonesianText) break;
      } catch (e) {}
    }

    if (!arabicText || !indonesianText) {
      return null;
    }

    return { arabicText, indonesianText };
  } catch (err) {
    return null;
  }
}

module.exports = {
  searchSubDL,
  extractSrtFromZipUrl,
  fetchSubDLDualSubtitles
};
