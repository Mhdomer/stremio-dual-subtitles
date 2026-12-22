'use strict';

const axios = require('axios');
const AdmZip = require('adm-zip');
const { decodeSubtitleBuffer } = require('../encoding');
const {
  selectEpisodeEntry,
  validateSubtitleLanguage,
  calculateReleaseScore,
  cleanSubtitleText
} = require('./subdlProvider');

const SUBSOURCE_BASE = 'https://api.subsource.net/api/v1';

function getSubSourceApiKey() {
  return process.env.SUBSOURCE_API_KEY || '';
}

function getReleaseLabel(sub) {
  if (!sub) return '';
  if (Array.isArray(sub.releaseInfo) && sub.releaseInfo.length > 0) {
    return sub.releaseInfo.join(' ');
  }
  return String(sub.releaseInfo || sub.releaseName || sub.title || '');
}

const SUBSOURCE_ZIP_CACHE_TTL_MS = 15 * 60 * 1000;
const SUBSOURCE_ZIP_CACHE_MAX = 30;
const subsourceBufCache = new Map();

function matchesEpisodeMeta(releaseText, season = null, episode = null) {
  const eNum = episode != null && episode !== '' && Number(episode) > 0 ? Number(episode) : null;
  if (eNum === null) return true;

  const sNum = season != null && season !== '' && Number(season) > 0 ? Number(season) : null;
  const text = String(releaseText || '');
  if (!text) return false;

  // Reject explicit wrong season tags (e.g. "S1" / "S01" / "Season 1" when targeting season 4)
  if (sNum !== null) {
    const seasonMentions = [...text.matchAll(/(?:^|[^a-z0-9])(?:s|season[\s._-]*)0*(\d{1,2})(?=[^a-z0-9]|$)/gi)]
      .map(m => Number(m[1]));
    if (seasonMentions.length > 0 && !seasonMentions.includes(sNum)) {
      return false;
    }

    const sPatterns = [
      new RegExp(`(?:^|[^a-z0-9])s0*${sNum}[\\s._-]*e0*${eNum}(?:[^0-9]|$)`, 'i'),
      new RegExp(`(?:^|[^0-9])0*${sNum}x0*${eNum}(?:[^0-9]|$)`, 'i')
    ];
    if (sPatterns.some(re => re.test(text))) return true;
  }

  // Strip CRC32 hashes, resolutions, codecs, track IDs, and season tags before episode checks
  const cleaned = text
    .replace(/\[[0-9a-fA-F]{8}\]/g, ' ')
    .replace(/\b(?:x264|x265|h264|h265|10bit|8bit|2160p|1080p|720p|480p|5\.1|7\.1|2\.0|track\d+|ma10p|hi10p)\b/gi, ' ')
    .replace(/(?:^|[^a-z0-9])(?:s\d{1,2}|season[\s._-]*\d{1,2})(?=[^a-z0-9]|$)/gi, ' ');

  // Allow full/split season packs when season matches (ZIP extractor selects the exact episode)
  const isSeasonPackTag =
    /\b(?:complete|batch|all[\s._-]*episodes|part[\s._-]*\d+|0?1[\s._~-]+(?:10|12|13|24|25|26)|14[\s._~-]+25)\b/i.test(text);
  const mentionsTargetSeason =
    sNum !== null &&
    new RegExp(`(?:^|[^a-z0-9])(?:s|season[\\s._-]*)0*${sNum}(?=[^a-z0-9]|$)`, 'i').test(text);
  const hasExplicitEpisode =
    /(?:^|[^a-z0-9])(?:s\d{1,2}[\s._-]*e\d{1,4}|\d{1,2}x\d{1,4}|(?:e|ep|episode)[\s._-]*\d{1,4}|-[\s._]*\d{1,4}(?:v\d)?(?:[\s._\-\[\(]|$))/i.test(cleaned);
  if (sNum !== null && (isSeasonPackTag || (mentionsTargetSeason && !hasExplicitEpisode))) {
    return true;
  }

  // Explicit episode / anime absolute numbering (e.g. "op1180", "1180 crunchyroll", "One Piece - 1180", "S2 - 01")
  const epPatterns = [
    new RegExp(`(?:^|[^a-z0-9])(?:e|ep|episode|op)[\\s._-]*0*${eNum}(?:[^0-9]|$)`, 'i'),
    new RegExp(`(?:^|[^a-z0-9])0*${eNum}(?:v\\d)?(?:[^a-z0-9]|$)`, 'i')
  ];
  return epPatterns.some(re => re.test(cleaned));
}

function isSubSourceJunk(sub) {
  if (!sub) return true;
  if (sub.foreignParts === true) return true;
  const label = getReleaseLabel(sub);
  return /\b(forced|commentary|trailer|teaser|signs[\s&_+]*songs?)\b/i.test(label);
}

function assToSrtBasic(assText) {
  const lines = String(assText || '').split(/\r?\n/);
  const cues = [];
  let idx = 1;
  for (const line of lines) {
    if (!line.startsWith('Dialogue:')) continue;
    const parts = line.substring(9).split(',');
    if (parts.length < 10) continue;
    const fmt = (t) => {
      const [h, m, s] = t.trim().split(':');
      const [sec, cs] = (s || '0.0').split('.');
      return `${String(h || 0).padStart(2, '0')}:${String(m || 0).padStart(2, '0')}:${String(sec || 0).padStart(2, '0')},${(String(cs || 0) + '00').slice(0, 3)}`;
    };
    const text = parts.slice(9).join(',').replace(/\\N/g, '\n').replace(/\{[^}]+\}/g, '').trim();
    if (text) {
      cues.push(`${idx++}\n${fmt(parts[1])} --> ${fmt(parts[2])}\n${text}\n`);
    }
  }
  return cues.join('\n');
}

async function searchSubSourceMovies(imdbId, type = 'movie', season = null) {
  const apiKey = getSubSourceApiKey();
  if (!apiKey) return [];

  const cleanId = String(imdbId).replace(/^tt/, '');
  const url = `${SUBSOURCE_BASE}/movies/search?searchType=imdb&imdb=tt${cleanId}`;
  const res = await axios.get(url, {
    headers: { 'X-API-Key': apiKey },
    timeout: 12000
  });

  const items = Array.isArray(res.data && res.data.data) ? res.data.data : [];
  if (items.length === 0) return [];

  if (type === 'series') {
    const sNum = season != null && season !== '' && Number(season) > 0 ? Number(season) : null;
    if (sNum !== null) {
      return items.filter(i => Number(i.season) === sNum);
    }
    return items.slice(0, 3);
  }

  return items.slice(0, 2);
}

async function listSubSourceByLang(movieId, language, limit = 60) {
  const apiKey = getSubSourceApiKey();
  if (!apiKey) return [];

  const url = `${SUBSOURCE_BASE}/subtitles?movieId=${movieId}&language=${language}&limit=${limit}`;
  const res = await axios.get(url, {
    headers: { 'X-API-Key': apiKey },
    timeout: 12000
  });

  return Array.isArray(res.data && res.data.data) ? res.data.data : [];
}

async function downloadSubSourceSrt(subtitleId, lang = null, season = null, episode = null) {
  const apiKey = getSubSourceApiKey();
  if (!apiKey) return null;

  let buf = null;
  const cached = subsourceBufCache.get(subtitleId);
  if (cached && (Date.now() - cached.ts) < SUBSOURCE_ZIP_CACHE_TTL_MS) {
    buf = cached.buf;
  } else {
    const url = `${SUBSOURCE_BASE}/subtitles/${subtitleId}/download`;
    const res = await axios.get(url, {
      headers: { 'X-API-Key': apiKey },
      responseType: 'arraybuffer',
      timeout: 15000
    });
    buf = Buffer.from(res.data);
    if (buf.length >= 4) {
      if (subsourceBufCache.size >= SUBSOURCE_ZIP_CACHE_MAX) {
        const oldestKey = subsourceBufCache.keys().next().value;
        subsourceBufCache.delete(oldestKey);
      }
      subsourceBufCache.set(subtitleId, { buf, ts: Date.now() });
    }
  }
  if (!buf || buf.length < 4) return null;

  // ZIP magic bytes: PK\x03\x04
  if (buf[0] === 0x50 && buf[1] === 0x4b) {
    const zip = new AdmZip(buf);
    const strictEp = episode != null && episode !== '' && Number(episode) > 0;
    const entry = selectEpisodeEntry(zip.getEntries(), season, episode, strictEp);
    if (!entry) return null;
    const decoded = decodeSubtitleBuffer(entry.getData(), lang);
    if (entry.entryName.toLowerCase().endsWith('.ass')) {
      return cleanSubtitleText(assToSrtBasic(decoded));
    }
    return cleanSubtitleText(decoded);
  }

  const decoded = decodeSubtitleBuffer(buf, lang);
  if (decoded.includes('[Script Info]') && decoded.includes('Dialogue:')) {
    return cleanSubtitleText(assToSrtBasic(decoded));
  }
  return cleanSubtitleText(decoded);
}

async function fetchSubSourceDualSubtitles(
  imdbId,
  type = 'movie',
  season = null,
  episode = null,
  releaseHint = '',
  minMatchRate = 0.85
) {
  try {
    if (!getSubSourceApiKey()) return null;

    let _test = null;
    try {
      _test = require('../addon')._test;
    } catch (_e) {}

    const movies = await searchSubSourceMovies(imdbId, type, season);
    if (movies.length === 0) return null;

    const minCueCount = type === 'series' ? 20 : 40;
    const arAll = [];
    const idAll = [];

    for (const movie of movies) {
      const [arSubs, idSubs] = await Promise.all([
        listSubSourceByLang(movie.movieId, 'arabic', 60).catch(() => []),
        listSubSourceByLang(movie.movieId, 'indonesian', 60).catch(() => [])
      ]);
      arAll.push(...arSubs);
      idAll.push(...idSubs);
    }

    const filterForTarget = (subs) => {
      const clean = subs.filter(s => !isSubSourceJunk(s));
      const pool = clean.length > 0 ? clean : subs;
      if (type === 'series' && episode != null && episode !== '') {
        return pool.filter(s => matchesEpisodeMeta(getReleaseLabel(s), season, episode));
      }
      return pool;
    };

    const arabicSubs = filterForTarget(arAll);
    const indonesianSubs = filterForTarget(idAll);
    if (arabicSubs.length === 0 || indonesianSubs.length === 0) return null;

    const candidatePairs = [];
    for (const ar of arabicSubs) {
      const arLabel = getReleaseLabel(ar);
      const arScore = calculateReleaseScore(arLabel, releaseHint, { hi: ar.hearingImpaired });
      for (const id of indonesianSubs) {
        const idLabel = getReleaseLabel(id);
        const idScore = calculateReleaseScore(idLabel, releaseHint, { hi: id.hearingImpaired });
        const hiCompat = (Boolean(ar.hearingImpaired) === Boolean(id.hearingImpaired)) ? 15 : -20;
        candidatePairs.push({
          ar,
          id,
          arLabel,
          idLabel,
          arScore,
          idScore,
          totalScore: arScore + idScore + hiCompat
        });
      }
    }

    candidatePairs.sort((a, b) => b.totalScore - a.totalScore);

    const parsedCache = new Map();
    async function getParsed(sub, lang) {
      const key = `${sub.subtitleId}_${lang}`;
      if (parsedCache.has(key)) return parsedCache.get(key);
      try {
        const text = await downloadSubSourceSrt(sub.subtitleId, lang, season, episode);
        if (!text || !validateSubtitleLanguage(text, lang)) {
          parsedCache.set(key, null);
          return null;
        }
        const parsed = _test ? _test.parseSrt(text) : [{ text }];
        if (_test && (!parsed || parsed.length < minCueCount)) {
          parsedCache.set(key, null);
          return null;
        }
        const entry = { text, parsed };
        parsedCache.set(key, entry);
        return entry;
      } catch (_err) {
        parsedCache.set(key, null);
        return null;
      }
    }

    let bestCandidate = null;
    const maxAttempts = Math.min(candidatePairs.length, 8);
    for (let i = 0; i < maxAttempts; i++) {
      const pair = candidatePairs[i];
      const arData = await getParsed(pair.ar, 'ar');
      if (!arData) continue;

      const idData = await getParsed(pair.id, 'id');
      if (!idData) continue;

      const anchorOn = (releaseHint && pair.idScore >= pair.arScore + 25) ? 'trans' : 'main';
      let matchRate = 1.0;
      let mergedSrt = null;

      if (_test && arData.parsed && idData.parsed) {
        const merged = _test.mergeSubtitles(arData.parsed, idData.parsed, {
          mainLang: 'ara',
          transLang: 'ind',
          anchorOn,
          includeUnmatchedTrans: true
        });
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
        arRelease: pair.arLabel,
        idRelease: pair.idLabel,
        anchorOn,
        provider: 'subsource'
      };

      if (matchRate >= minMatchRate) return result;
      if (!bestCandidate || matchRate > bestCandidate.matchRate) bestCandidate = result;
    }

    if (bestCandidate && bestCandidate.matchRate > 0.25) {
      return bestCandidate;
    }
    return null;
  } catch (_err) {
    return null;
  }
}

module.exports = {
  searchSubSourceMovies,
  listSubSourceByLang,
  downloadSubSourceSrt,
  fetchSubSourceDualSubtitles,
  matchesEpisodeMeta
};
