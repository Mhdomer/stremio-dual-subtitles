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

function fetchBufferOnce(fullUrl, redirectsLeft = 3) {
  return new Promise((resolve, reject) => {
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
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
        const nextUrl = res.headers.location.startsWith('http')
          ? res.headers.location
          : `https://${parsed.hostname}${res.headers.location}`;
        res.resume();
        return fetchBufferOnce(nextUrl, redirectsLeft - 1).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        const err = new Error(`HTTP ${res.statusCode}`);
        err.statusCode = res.statusCode;
        return reject(err);
      }
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject);
  });
}

const ZIP_CACHE_TTL_MS = 15 * 60 * 1000;
const ZIP_CACHE_MAX = 30;
const zipBufferCache = new Map();

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchBufferWithBackoff(url) {
  let lastErr = null;
  for (const delay of [0, 2000, 5000]) {
    if (delay > 0) await sleepMs(delay);
    try {
      return await fetchBufferOnce(url);
    } catch (err) {
      lastErr = err;
      if (err.statusCode !== 429) throw err;
    }
  }
  throw lastErr;
}

async function downloadZipBuffer(zipUrl) {
  const raw = zipUrl || '';
  const cleanPath = raw.split('?')[0];
  const strippedUrl = cleanPath.startsWith('http') ? cleanPath : `https://dl.subdl.com${cleanPath}`;
  const fullOriginalUrl = raw.startsWith('http') ? raw : `https://dl.subdl.com${raw}`;

  const cached = zipBufferCache.get(strippedUrl);
  if (cached && (Date.now() - cached.ts) < ZIP_CACHE_TTL_MS) {
    return cached.buf;
  }

  let buf;
  try {
    // Try stripped URL first to conserve SubDL download quota
    buf = await fetchBufferWithBackoff(strippedUrl);
  } catch (err) {
    if (err.statusCode === 403) {
      const authedUrl = fullOriginalUrl.includes('api_key=')
        ? fullOriginalUrl
        : (SUBDL_API_KEY ? `${strippedUrl}?api_key=${SUBDL_API_KEY}` : null);
      if (authedUrl && authedUrl !== strippedUrl) {
        buf = await fetchBufferWithBackoff(authedUrl);
      } else {
        throw err;
      }
    } else {
      throw err;
    }
  }

  if (buf && buf.length > 0) {
    if (zipBufferCache.size >= ZIP_CACHE_MAX) {
      const oldestKey = zipBufferCache.keys().next().value;
      zipBufferCache.delete(oldestKey);
    }
    zipBufferCache.set(strippedUrl, { buf, ts: Date.now() });
  }
  return buf;
}

function isValidSubtitleEntry(entry) {
  if (!entry || entry.isDirectory) return false;
  const name = (entry.entryName || '').replace(/\\/g, '/');
  if (!name || name.includes('__MACOSX/')) return false;
  const base = name.split('/').pop() || '';
  if (base.startsWith('._')) return false;
  const lower = base.toLowerCase();
  return lower.endsWith('.srt') || lower.endsWith('.ass');
}

function stripNonEpisodeTokens(name) {
  return String(name || '')
    .replace(/\[[0-9a-fA-F]{8}\]/g, ' ')
    .replace(/\b(?:x264|x265|h264|h265|10bit|8bit|2160p|1080p|720p|480p|5\.1|7\.1|2\.0|track\d+|ma10p|hi10p)\b/gi, ' ')
    .replace(/(?:^|[^a-z0-9])(?:s\d{1,2}|season[\s._-]*\d{1,2})(?=[^a-z0-9]|$)/gi, ' ');
}

function selectEpisodeEntry(entries, season = null, episode = null, strictEpisodeMatch = false) {
  const valid = (entries || []).filter(isValidSubtitleEntry);
  if (valid.length === 0) return null;

  const srtEntries = valid.filter(e => e.entryName.toLowerCase().endsWith('.srt'));
  const pool = srtEntries.length > 0 ? srtEntries : valid;

  const sNum = season != null && season !== '' && Number(season) > 0 ? Number(season) : null;
  const eNum = episode != null && episode !== '' && Number(episode) > 0 ? Number(episode) : null;

  if (eNum !== null) {
    const strictPatterns = [];
    if (sNum !== null) {
      strictPatterns.push(
        new RegExp(`(?:^|[^a-z0-9])s0*${sNum}[\\s._-]*e0*${eNum}(?:[^0-9]|$)`, 'i'),
        new RegExp(`(?:^|[^0-9])0*${sNum}x0*${eNum}(?:[^0-9]|$)`, 'i')
      );
    }
    strictPatterns.push(
      new RegExp(`(?:^|[^a-z0-9])(?:e|ep|episode|op)[\\s._-]*0*${eNum}(?:[^0-9]|$)`, 'i')
    );

    for (const pattern of strictPatterns) {
      const match = pool.find(e => pattern.test(e.entryName));
      if (match) return match;
    }

    const barePattern = new RegExp(`(?:^|[^a-z0-9])0*${eNum}(?:v\\d)?(?:[^a-z0-9]|$)`, 'i');
    const bareMatch = pool.find(e => barePattern.test(stripNonEpisodeTokens(e.entryName)));
    if (bareMatch) return bareMatch;

    if (strictEpisodeMatch || pool.length > 1) {
      return null;
    }
  }

  return pool[0];
}

async function extractSrtFromZipUrl(zipUrl, lang = null, season = null, episode = null, strictEpisodeMatch = false) {
  const buffer = await downloadZipBuffer(zipUrl);
  const zip = new AdmZip(buffer);
  const entry = selectEpisodeEntry(zip.getEntries(), season, episode, strictEpisodeMatch);
  if (!entry) return null;

  const rawBuf = entry.getData();
  const decoded = decodeSubtitleBuffer(rawBuf, lang);
  if (entry.entryName.toLowerCase().endsWith('.ass')) {
    return cleanSubtitleText(assToSrt(decoded));
  }
  return cleanSubtitleText(decoded);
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

const JUNK_META_RE = /\b(forced|signs[\s&_+]*songs?|songs?[\s&_+]*signs|only[\s._-]*signs|commentary|trailer|teaser)\b/i;
const MACHINE_TRANSLATED_RE = /\b(machine[\s._-]*translat(?:e|ed|ion)?|google[\s._-]*translat(?:e|ed|ion)?|auto[\s._-]*translat(?:e|ed|ion)?|deepl|ai[\s._-]*translat(?:e|ed|ion)?)\b/i;
const HI_NAME_RE = /(?:^|[\s._(\[-])(?:sdh|hearing[\s._-]*impaired)(?:$|[\s._)\]-])|(?:[._(\[-])hi(?:$|[._)\]-])/i;

function isJunkSubtitleMeta(sub) {
  if (!sub) return true;
  const meta = `${sub.release_name || ''} ${sub.name || ''} ${sub.comment || ''}`;
  return JUNK_META_RE.test(meta);
}

function isHearingImpairedSub(sub) {
  if (!sub) return false;
  if (sub.hi === true || sub.hi === 1 || sub.hi === '1') return true;
  const meta = `${sub.release_name || ''} ${sub.name || ''}`;
  return HI_NAME_RE.test(meta);
}

function tokenizeRelease(name) {
  if (!name) return new Set();
  const lower = name.toLowerCase()
    .replace(/[^a-z0-9]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  return new Set(lower);
}

function calculateReleaseScore(subRelease, targetHint = '', subMeta = null) {
  if (!subRelease) return 0;
  let score = 0;
  const subTokens = tokenizeRelease(subRelease);

  if (targetHint) {
    const targetTokens = tokenizeRelease(targetHint);
    const wantsBluray = ['bluray', 'bdrip', 'brrip', 'remux'].some(t => targetTokens.has(t));
    const wantsWeb = ['webrip', 'webdl', 'web'].some(t => targetTokens.has(t));
    const wantsExtended = ['extended', 'unrated', 'imax', 'remastered'].some(t => targetTokens.has(t));
    const isBluray = ['bluray', 'bdrip', 'brrip', 'remux'].some(t => subTokens.has(t));
    const isWeb = ['webrip', 'webdl', 'web'].some(t => subTokens.has(t));
    const isExtended = ['extended', 'unrated', 'imax', 'remastered'].some(t => subTokens.has(t));

    for (const token of targetTokens) {
      if (subTokens.has(token)) {
        if (['extended', 'unrated', 'imax', 'remastered'].includes(token)) score += 60;
        else if (['bluray', 'bdrip', 'brrip', 'remux'].includes(token)) score += 40;
        else if (['webrip', 'webdl', 'web'].includes(token)) score += 35;
        else if (['1080p', '2160p', '720p', '4k'].includes(token)) score += 25;
        else if (['yify', 'yts', 'rarbg', 'psa', 'pahe'].includes(token)) score += 30;
        else if (token.length > 2) score += 10;
      }
    }

    if (wantsWeb && !wantsBluray && isBluray && !isWeb) score -= 25;
    if (wantsBluray && !wantsWeb && isWeb && !isBluray) score -= 25;
    if (wantsExtended && !isExtended) score -= 50;
    if (!wantsExtended && isExtended) score -= 35;
  }

  // Baseline quality preferences
  if (subTokens.has('bluray') || subTokens.has('bdrip') || subTokens.has('remux')) score += 15;
  if (subTokens.has('1080p') || subTokens.has('2160p')) score += 10;
  if (subTokens.has('yify') || subTokens.has('yts')) score += 5;
  if (subTokens.has('trailer')) score -= 100;
  if (subTokens.has('cam') || subTokens.has('ts') || subTokens.has('hdcam')) score -= 80;

  const fullMeta = subMeta ? `${subRelease} ${subMeta.comment || ''}` : subRelease;
  if (JUNK_META_RE.test(fullMeta)) score -= 150;
  if (MACHINE_TRANSLATED_RE.test(fullMeta)) score -= 40;
  if ((subMeta && isHearingImpairedSub(subMeta)) || HI_NAME_RE.test(subRelease)) score -= 10;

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

  // Prefer pairing HI with HI or non-HI with non-HI so SDH sound effects don't skew alignment
  const arHI = isHearingImpairedSub(arSub);
  const idHI = isHearingImpairedSub(idSub);
  score += (arHI === idHI) ? 15 : -20;

  // Strongly prefer matching Extended/Unrated cut editions across both languages
  const arExt = arTokens.has('extended') || arTokens.has('unrated');
  const idExt = idTokens.has('extended') || idTokens.has('unrated');
  if (arExt && idExt) score += 60;
  else if (arExt !== idExt) score -= 50;

  return score;
}

function filterOutJunk(subs) {
  if (!Array.isArray(subs) || subs.length === 0) return [];
  const clean = subs.filter(sub => !isJunkSubtitleMeta(sub));
  return clean.length > 0 ? clean : subs;
}

async function querySubDLByLanguage(cleanId, langCode, type = 'movie', season = null, episode = null) {
  const subdlType = type === 'series' ? 'tv' : 'movie';
  let apiUrl = `https://api.subdl.com/api/v1/subtitles?api_key=${SUBDL_API_KEY}&imdb_id=tt${cleanId}&languages=${langCode}&type=${subdlType}&subs_per_page=30`;

  if (subdlType === 'tv') {
    if (season) apiUrl += `&season_number=${season}`;
    if (episode) apiUrl += `&episode_number=${episode}`;
  }

  const res = await axios.get(apiUrl, { timeout: 12000 });
  if (!res.data || !res.data.status || !Array.isArray(res.data.subtitles)) {
    return [];
  }
  return res.data.subtitles;
}

function matchesTargetEpisode(sub, episode) {
  const eNum = episode != null && episode !== '' && Number(episode) > 0 ? Number(episode) : null;
  if (eNum === null) return true;

  // If SubDL reports a specific episode number, it must match unless release name is a range containing eNum
  const name = `${sub.release_name || ''} ${sub.name || ''}`;
  const rangeMatch = name.match(/(?:^|[^0-9])(\d{1,4})\s*[-~]\s*(?:e|ep)?(\d{1,4})(?:[^0-9]|$)/i);
  if (rangeMatch) {
    const startEp = Number(rangeMatch[1]);
    const endEp = Number(rangeMatch[2]);
    if (eNum >= startEp && eNum <= endEp) return true;
  }

  if (sub.episode != null && sub.episode !== '' && Number(sub.episode) > 0) {
    return Number(sub.episode) === eNum;
  }

  // Season pack (sub.episode is null): allow it only if it doesn't explicitly claim a different single episode
  const explicitEp = name.match(/(?:^|[^a-z0-9])(?:s\d+[\s._-]*e|e|ep|episode)[\s._-]*0*(\d{1,4})(?:[^0-9]|$)/i);
  if (explicitEp && Number(explicitEp[1]) !== eNum) {
    return false;
  }
  return true;
}

async function searchSubDL(imdbId, type = 'movie', season = null, episode = null) {
  if (!SUBDL_API_KEY) {
    return { arabicSubs: [], indonesianSubs: [] };
  }
  const cleanId = String(imdbId).replace(/^tt/, '');
  const s = type === 'series' ? season : null;
  const e = type === 'series' ? episode : null;

  const [arRaw, idRaw] = await Promise.all([
    querySubDLByLanguage(cleanId, 'ar', type, s, e).catch(() => []),
    querySubDLByLanguage(cleanId, 'id', type, s, e).catch(() => [])
  ]);

  const filterSeries = (list) => (type === 'series' && e ? list.filter(sub => matchesTargetEpisode(sub, e)) : list);

  let arabicSubs = filterSeries(filterOutJunk(arRaw.filter(sub => sub.lang && sub.lang.toLowerCase() === 'arabic')));
  let indonesianSubs = filterSeries(filterOutJunk(idRaw.filter(sub => sub.lang && sub.lang.toLowerCase() === 'indonesian')));

  // If either language is missing for a series episode, also query season-level packs
  if (type === 'series' && s && e && (arabicSubs.length === 0 || indonesianSubs.length === 0)) {
    const targetEp = Number(e);
    const fetchSeasonFallback = async (langCode, expectedLang) => {
      try {
        const seasonSubs = await querySubDLByLanguage(cleanId, langCode, type, s, null);
        return filterOutJunk(
          seasonSubs
            .filter(sub => sub.lang && sub.lang.toLowerCase() === expectedLang)
            .filter(sub => sub.episode == null || sub.episode === '' || Number(sub.episode) === targetEp)
            .map(sub => ({ ...sub, _seasonPackFallback: true }))
        );
      } catch (err) {
        return [];
      }
    };

    if (arabicSubs.length === 0) {
      arabicSubs = await fetchSeasonFallback('ar', 'arabic');
    }
    if (indonesianSubs.length === 0) {
      indonesianSubs = await fetchSeasonFallback('id', 'indonesian');
    }
  }

  return { arabicSubs, indonesianSubs };
}

async function tryHybridMerge({
  imdbId,
  type,
  season,
  episode,
  releaseHint,
  minMatchRate,
  arabicSubs,
  indonesianSubs,
  getParsed,
  addon,
  videoParams
}) {
  if (!addon || !addon._test || !addon.fetchAllSubtitles || !addon.filterSubtitlesByLanguage || !addon.fetchSubtitleContent) {
    return null;
  }

  // OpenSubtitles v3 requires both season and episode for series; without season it returns random episodes
  if (type === 'series' && (!season || !episode)) {
    return null;
  }

  const allOsSubs = await addon.fetchAllSubtitles(imdbId, type, season, episode, videoParams || {});
  if (!allOsSubs || allOsSubs.length === 0) return null;

  const _test = addon._test;
  let bestCandidate = null;

  const evalPair = (arText, arParsed, arLabel, idText, idParsed, idLabel, anchorOn = 'main') => {
    const merged = _test.mergeSubtitles(arParsed, idParsed, {
      mainLang: 'ara',
      transLang: 'ind',
      anchorOn,
      includeUnmatchedTrans: true
    });
    const matchRate = merged ? (merged.matchRate || 0) : 0;
    if (!merged || merged.length === 0) return null;
    return {
      arabicText: arText,
      indonesianText: idText,
      mergedSrt: _test.formatSrt(merged),
      matchRate,
      arRelease: arLabel,
      idRelease: idLabel,
      anchorOn,
      hybrid: true
    };
  };

  // SubDL Arabic + OpenSubtitles Indonesian
  if (arabicSubs.length > 0) {
    const osInd = addon.filterSubtitlesByLanguage(allOsSubs, 'ind') || [];
    if (osInd.length > 0) {
      const rankedAr = [...arabicSubs]
        .sort((a, b) =>
          calculateReleaseScore((b.release_name || '') + ' ' + (b.name || ''), releaseHint) -
          calculateReleaseScore((a.release_name || '') + ' ' + (a.name || ''), releaseHint)
        )
        .slice(0, 3);

      for (const arSub of rankedAr) {
        const arData = await getParsed(arSub, 'ar');
        if (!arData || !arData.parsed) continue;
        for (const idSub of osInd.slice(0, 3)) {
          const idText = await addon.fetchSubtitleContent(idSub.url, 'ind');
          if (!idText || !validateSubtitleLanguage(idText, 'id')) continue;
          const idParsed = _test.parseSrt(idText);
          if (!idParsed || idParsed.length === 0) continue;

          const res = evalPair(
            arData.text,
            arData.parsed,
            `SubDL:${arSub.release_name || arSub.name}`,
            idText,
            idParsed,
            `OpenSubtitles:${idSub.id}`
          );
          if (!res) continue;
          if (res.matchRate >= minMatchRate) return res;
          if (!bestCandidate || res.matchRate > bestCandidate.matchRate) bestCandidate = res;
        }
      }
    }
  }

  // OpenSubtitles Arabic + SubDL Indonesian
  if (indonesianSubs.length > 0) {
    const osAra = addon.filterSubtitlesByLanguage(allOsSubs, 'ara') || [];
    if (osAra.length > 0) {
      const rankedId = [...indonesianSubs]
        .sort((a, b) =>
          calculateReleaseScore((b.release_name || '') + ' ' + (b.name || ''), releaseHint) -
          calculateReleaseScore((a.release_name || '') + ' ' + (a.name || ''), releaseHint)
        )
        .slice(0, 3);

      for (const idSub of rankedId) {
        const idData = await getParsed(idSub, 'id');
        if (!idData || !idData.parsed) continue;
        for (const arSub of osAra.slice(0, 3)) {
          const arText = await addon.fetchSubtitleContent(arSub.url, 'ara');
          if (!arText || !validateSubtitleLanguage(arText, 'ar')) continue;
          const arParsed = _test.parseSrt(arText);
          if (!arParsed || arParsed.length === 0) continue;

          const res = evalPair(
            arText,
            arParsed,
            `OpenSubtitles:${arSub.id}`,
            idData.text,
            idData.parsed,
            `SubDL:${idSub.release_name || idSub.name}`
          );
          if (!res) continue;
          if (res.matchRate >= minMatchRate) return res;
          if (!bestCandidate || res.matchRate > bestCandidate.matchRate) bestCandidate = res;
        }
      }
    }
  }

  if (bestCandidate && bestCandidate.matchRate > 0.25) {
    return bestCandidate;
  }
  return null;
}

async function fetchSubDLDualSubtitles(
  imdbId,
  type = 'movie',
  season = null,
  episode = null,
  releaseHint = '',
  minMatchRate = 0.85,
  options = {}
) {
  try {
    const { allowHybrid = true, videoParams = {} } = options || {};
    const minCueCount = type === 'series' ? 20 : 40;

    let addon = null;
    let _test = null;
    try {
      addon = require('../addon');
      _test = addon._test;
    } catch (e) {}

    const { arabicSubs, indonesianSubs } = await searchSubDL(imdbId, type, season, episode);

    const parsedCache = new Map();
    async function getParsed(sub, lang) {
      const key = `${sub.url}_${lang}_${season || ''}_${episode || ''}`;
      if (parsedCache.has(key)) return parsedCache.get(key);
      try {
        const strictEp = Boolean(sub._seasonPackFallback);
        const text = await extractSrtFromZipUrl(sub.url, lang, season, episode, strictEp);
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
      } catch (e) {
        parsedCache.set(key, null);
        return null;
      }
    }

    if (arabicSubs.length > 0 && indonesianSubs.length > 0) {
      const candidatePairs = [];
      for (const ar of arabicSubs) {
        const arScore = calculateReleaseScore((ar.release_name || '') + ' ' + (ar.name || ''), releaseHint, ar);
        for (const id of indonesianSubs) {
          const idScore = calculateReleaseScore((id.release_name || '') + ' ' + (id.name || ''), releaseHint, id);
          const compat = pairCompatibilityScore(ar, id);
          candidatePairs.push({
            ar,
            id,
            arScore,
            idScore,
            totalScore: arScore + idScore + compat
          });
        }
      }

      candidatePairs.sort((a, b) => b.totalScore - a.totalScore);

      let bestCandidate = null;
      const maxAttempts = Math.min(candidatePairs.length, 12);
      for (let i = 0; i < maxAttempts; i++) {
        const pair = candidatePairs[i];
        const arData = await getParsed(pair.ar, 'ar');
        if (!arData) continue;

        const idData = await getParsed(pair.id, 'id');
        if (!idData) continue;

        // Anchor timeline to whichever track better matches the video stream filename/hint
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
          arRelease: pair.ar.release_name || pair.ar.name,
          idRelease: pair.id.release_name || pair.id.name,
          score: pair.totalScore,
          anchorOn,
          hybrid: false
        };

        if (matchRate >= minMatchRate) {
          return result;
        }

        if (!bestCandidate || matchRate > bestCandidate.matchRate) {
          bestCandidate = result;
        }
      }

      if (bestCandidate && bestCandidate.matchRate > 0.25) {
        return bestCandidate;
      }
    }

    // Cross-provider hybrid merge if SubDL had only one language or pairs failed alignment
    if (allowHybrid && (arabicSubs.length > 0 || indonesianSubs.length > 0)) {
      const hybridRes = await tryHybridMerge({
        imdbId,
        type,
        season,
        episode,
        releaseHint,
        minMatchRate,
        arabicSubs,
        indonesianSubs,
        getParsed,
        addon,
        videoParams
      });
      if (hybridRes) return hybridRes;
    }

    return null;
  } catch (err) {
    return null;
  }
}

module.exports = {
  searchSubDL,
  selectEpisodeEntry,
  extractSrtFromZipUrl,
  fetchSubDLDualSubtitles,
  tryHybridMerge,
  validateSubtitleLanguage,
  isJunkSubtitleMeta,
  isHearingImpairedSub,
  calculateReleaseScore,
  pairCompatibilityScore,
  cleanSubtitleText
};
