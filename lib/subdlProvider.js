'use strict';

const https = require('https');
const axios = require('axios');
const AdmZip = require('adm-zip');
const { decodeSubtitleBuffer } = require('../encoding');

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

function cleanSubtitleText(text) {
  if (!text) return text;
  return text
    .replace(/\{[^}]+\}/g, '') // remove ASS style tags like {\an8}, {\fn...}, {\pos...}
    .replace(/&lrm;|&rlm;/gi, '') // remove HTML directional entities
    .replace(/[\u200E\u200F\u202A-\u202E]/g, '') // remove unicode directional marks
    .replace(/\r\n/g, '\n');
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

function downloadZipBuffer(zipUrl) {
  return new Promise((resolve, reject) => {
    // Strip ?api_key=... to bypass SubDL's download quota and prevent 429
    const cleanPath = (zipUrl || '').split('?')[0];
    const fullUrl = cleanPath.startsWith('http') ? cleanPath : `https://dl.subdl.com${cleanPath}`;
    const parsed = new URL(fullUrl);

    const options = {
      hostname: parsed.hostname,
      path: parsed.pathname + (parsed.search || ''),
      headers: {
        'User-Agent': 'curl/8.5.0',
        'Accept': '*/*'
      }
    };

    https.get(options, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return downloadZipBuffer(res.headers.location).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject);
  });
}

async function extractSrtFromZipUrl(zipUrl, lang = null) {
  const buffer = await downloadZipBuffer(zipUrl);
  const zip = new AdmZip(buffer);
  const entries = zip.getEntries();

  // Prefer .srt first
  let srtEntry = entries.find(e => e.entryName.toLowerCase().endsWith('.srt'));
  if (srtEntry) {
    const rawBuf = srtEntry.getData();
    const text = decodeSubtitleBuffer(rawBuf, lang);
    return cleanSubtitleText(text);
  }

  // Fallback to .ass and convert
  let assEntry = entries.find(e => e.entryName.toLowerCase().endsWith('.ass'));
  if (assEntry) {
    const rawBuf = assEntry.getData();
    const assText = decodeSubtitleBuffer(rawBuf, lang);
    const converted = assToSrt(assText);
    return cleanSubtitleText(converted);
  }

  return null;
}

function validateSubtitleLanguage(text, lang) {
  if (!text || text.length < 50) return false;
  const clean = text.replace(/<[^>]+>/g, '').replace(/\{[^}]+\}/g, '');
  const norm = (lang || '').toLowerCase();

  if (norm === 'ar' || norm === 'ara' || norm === 'arabic') {
    const arabicChars = (clean.match(/[\u0600-\u06FF]/g) || []).length;
    // Farsi / Persian specific characters: گ, چ, پ, ژ
    const farsiChars = (clean.match(/[گچپژ]/g) || []).length;
    if (farsiChars > 15) {
      return false; // Reject Persian
    }
    return arabicChars >= 30;
  }

  if (norm === 'id' || norm === 'ind' || norm === 'indonesian') {
    // Dutch stopwords check (to catch mislabeled SubDL uploads)
    const dutchStopwords = /\b(wie|het|een|niet|voor|van|maar|zijn|mijn|jouw|watjes|als|geen|naar|over|wezen|kunnen|worden)\b/gi;
    const dutchMatches = (clean.match(dutchStopwords) || []).length;
    if (dutchMatches > 8) {
      return false; // Reject Dutch
    }

    // Indonesian stopwords check
    const idWords = /\b(yang|dan|di|ini|itu|aku|kamu|tidak|adalah|dengan|untuk|pada|karena|bisa|juga|saya|dia|mereka|kita|kau|tahu)\b/gi;
    const idMatches = (clean.match(idWords) || []).length;
    return idMatches >= 3;
  }

  return true;
}

function tokenizeRelease(name) {
  if (!name) return new Set();
  const lower = name.toLowerCase()
    .replace(/[^a-z0-9]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  return new Set(lower);
}

function calculateReleaseScore(subRelease, targetHint = '') {
  if (!subRelease) return 0;
  let score = 0;
  const subTokens = tokenizeRelease(subRelease);

  if (targetHint) {
    const targetTokens = tokenizeRelease(targetHint);
    for (const token of targetTokens) {
      if (subTokens.has(token)) {
        if (['bluray', 'bdrip', 'brrip', 'remux'].includes(token)) score += 40;
        else if (['webrip', 'webdl', 'web'].includes(token)) score += 35;
        else if (['1080p', '2160p', '720p', '4k'].includes(token)) score += 25;
        else if (['yify', 'yts', 'rarbg', 'psa', 'pahe'].includes(token)) score += 30;
        else if (token.length > 2) score += 10;
      }
    }
  }

  // Baseline quality preferences
  if (subTokens.has('bluray') || subTokens.has('bdrip') || subTokens.has('remux')) score += 15;
  if (subTokens.has('1080p') || subTokens.has('2160p')) score += 10;
  if (subTokens.has('yify') || subTokens.has('yts')) score += 5;
  if (subTokens.has('trailer')) score -= 100;
  if (subTokens.has('cam') || subTokens.has('ts') || subTokens.has('hdcam')) score -= 80;

  return score;
}

function pairCompatibilityScore(arSub, idSub) {
  let score = 0;
  const arTokens = tokenizeRelease((arSub.release_name || '') + ' ' + (arSub.name || ''));
  const idTokens = tokenizeRelease((idSub.release_name || '') + ' ' + (idSub.name || ''));

  const arIsBluray = arTokens.has('bluray') || arTokens.has('bdrip') || arTokens.has('brrip') || arTokens.has('remux');
  const idIsBluray = idTokens.has('bluray') || idTokens.has('bdrip') || idTokens.has('brrip') || idTokens.has('remux');
  if (arIsBluray && idIsBluray) score += 50;

  const arIsWeb = arTokens.has('webrip') || arTokens.has('webdl') || arTokens.has('web');
  const idIsWeb = idTokens.has('webrip') || idTokens.has('webdl') || idTokens.has('web');
  if (arIsWeb && idIsWeb) score += 40;

  if ((arIsBluray && idIsWeb) || (arIsWeb && idIsBluray)) score -= 30;

  for (const res of ['2160p', '4k', '1080p', '720p']) {
    if (arTokens.has(res) && idTokens.has(res)) {
      score += 20;
      break;
    }
  }

  for (const group of ['yify', 'yts', 'rarbg', 'psa', 'pahe', 'wiki']) {
    if (arTokens.has(group) && idTokens.has(group)) {
      score += 35;
      break;
    }
  }

  return score;
}

async function searchSubDL(imdbId, type = 'movie', season = null, episode = null) {
  if (!SUBDL_API_KEY) {
    return { arabicSubs: [], indonesianSubs: [] };
  }
  const cleanId = String(imdbId).replace(/^tt/, '');
  let apiUrl = `https://api.subdl.com/api/v1/subtitles?api_key=${SUBDL_API_KEY}&imdb_id=tt${cleanId}&languages=ar,id`;

  if (type === 'series' && season && episode) {
    apiUrl += `&season=${season}&episode=${episode}`;
  }

  const res = await axios.get(apiUrl, { timeout: 12000 });
  if (!res.data || !res.data.status || !Array.isArray(res.data.subtitles)) {
    return { arabicSubs: [], indonesianSubs: [] };
  }

  const arabicSubs = res.data.subtitles.filter(s => s.lang && s.lang.toLowerCase() === 'arabic');
  const indonesianSubs = res.data.subtitles.filter(s => s.lang && s.lang.toLowerCase() === 'indonesian');

  return { arabicSubs, indonesianSubs };
}

async function fetchSubDLDualSubtitles(imdbId, type = 'movie', season = null, episode = null, releaseHint = '', minMatchRate = 0.50) {
  try {
    // Dynamically load _test for merge validation
    let _test = null;
    try {
      const addon = require('../addon');
      _test = addon._test;
    } catch (e) {}

    const { arabicSubs, indonesianSubs } = await searchSubDL(imdbId, type, season, episode);

    if (arabicSubs.length === 0 || indonesianSubs.length === 0) {
      return null;
    }

    // Build candidate pairs with compatibility and release scores
    const candidatePairs = [];
    for (const ar of arabicSubs) {
      const arScore = calculateReleaseScore((ar.release_name || '') + ' ' + (ar.name || ''), releaseHint);
      for (const id of indonesianSubs) {
        const idScore = calculateReleaseScore((id.release_name || '') + ' ' + (id.name || ''), releaseHint);
        const compat = pairCompatibilityScore(ar, id);
        candidatePairs.push({
          ar,
          id,
          totalScore: arScore + idScore + compat
        });
      }
    }

    candidatePairs.sort((a, b) => b.totalScore - a.totalScore);

    const parsedCache = new Map();
    async function getParsed(sub, lang) {
      const key = `${sub.url}_${lang}`;
      if (parsedCache.has(key)) return parsedCache.get(key);
      try {
        const text = await extractSrtFromZipUrl(sub.url, lang);
        if (!text || !validateSubtitleLanguage(text, lang)) {
          parsedCache.set(key, null);
          return null;
        }
        const parsed = _test ? _test.parseSrt(text) : [{ text }];
        const entry = { text, parsed };
        parsedCache.set(key, entry);
        return entry;
      } catch (e) {
        parsedCache.set(key, null);
        return null;
      }
    }

    let bestCandidate = null;

    // Try candidates in order
    const maxAttempts = Math.min(candidatePairs.length, 12);
    for (let i = 0; i < maxAttempts; i++) {
      const pair = candidatePairs[i];
      const arData = await getParsed(pair.ar, 'ar');
      if (!arData) continue;

      const idData = await getParsed(pair.id, 'id');
      if (!idData) continue;

      let matchRate = 1.0;
      let mergedSrt = null;

      if (_test && arData.parsed && idData.parsed) {
        const merged = _test.mergeSubtitles(arData.parsed, idData.parsed, { mainLang: 'ara', transLang: 'ind' });
        matchRate = merged ? (merged.matchRate || 0) : 0;
        if (merged && merged.length > 0) {
          mergedSrt = _test.formatSrt(merged);
        }
      }

      const result = {
        arabicText: arData.text,
        indonesianText: idData.text,
        mergedSrt,
        matchRate,
        arRelease: pair.ar.release_name || pair.ar.name,
        idRelease: pair.id.release_name || pair.id.name,
        score: pair.totalScore
      };

      if (matchRate >= minMatchRate) {
        return result; // Passed quality gate!
      }

      if (!bestCandidate || matchRate > bestCandidate.matchRate) {
        bestCandidate = result;
      }
    }

    // If no candidate cleared minMatchRate, return the highest match rate found if > 25%
    if (bestCandidate && bestCandidate.matchRate > 0.25) {
      return bestCandidate;
    }

    return null;
  } catch (err) {
    return null;
  }
}

module.exports = {
  searchSubDL,
  extractSrtFromZipUrl,
  fetchSubDLDualSubtitles,
  validateSubtitleLanguage,
  calculateReleaseScore,
  pairCompatibilityScore,
  cleanSubtitleText
};
