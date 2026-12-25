#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const https = require('https');
const readline = require('readline');
const { execFileSync } = require('child_process');
const os = require('os');

// Determine dual-subtitles repo path dynamically across CachyOS and Debian
const candidatePaths = [
  __dirname,
  '/mnt/data/Projects/stremio-dual-subtitles',
  '/home/mhdomar/stremio-dual-subtitles-master',
  path.join(__dirname, '..')
];
const repoPath = candidatePaths.find(p => fs.existsSync(path.join(p, 'addon.js'))) || candidatePaths[0];

require('dotenv').config({ path: path.join(repoPath, '.env') });

const { generateDynamicSubtitle, _test } = require(path.join(repoPath, 'addon.js'));
const { normalizeLanguageCode } = require(path.join(repoPath, 'encoding.js'));
const { fetchSubDLDualSubtitles } = require(path.join(repoPath, 'lib/subdlProvider.js'));
const { fetchSubSourceDualSubtitles } = require(path.join(repoPath, 'lib/subsourceProvider.js'));
const { debugServer } = require(path.join(repoPath, 'lib/debug.js'));

// Suppress internal debug logs unless DEBUG=1
if (!process.env.DEBUG) {
  debugServer.log = () => {};
  debugServer.warn = () => {};
  debugServer.error = () => {};
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

function ask(rl, question, defaultValue = '') {
  return new Promise((resolve) => {
    const prompt = defaultValue ? `${question} [${defaultValue}]: ` : `${question}: `;
    rl.question(prompt, (answer) => {
      resolve(answer.trim() || defaultValue);
    });
  });
}

function shiftSrt(srtText, offsetMs) {
  if (!srtText || !offsetMs || isNaN(offsetMs)) return srtText;

  function parseTimeToMs(str) {
    const parts = str.trim().replace('.', ',').split(':');
    const secParts = parts[2].split(',');
    const h = parseInt(parts[0], 10) || 0;
    const m = parseInt(parts[1], 10) || 0;
    const s = parseInt(secParts[0], 10) || 0;
    const ms = parseInt(secParts[1], 10) || 0;
    return h * 3600000 + m * 60000 + s * 1000 + ms;
  }

  function msToSrtTime(ms) {
    if (ms < 0) ms = 0;
    const h = Math.floor(ms / 3600000);
    ms %= 3600000;
    const m = Math.floor(ms / 60000);
    ms %= 60000;
    const s = Math.floor(ms / 1000);
    const millis = ms % 1000;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
  }

  const timeRegex = /(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})/g;
  return srtText.replace(timeRegex, (match, startStr, endStr) => {
    const newStart = msToSrtTime(parseTimeToMs(startStr) + offsetMs);
    const newEnd = msToSrtTime(parseTimeToMs(endStr) + offsetMs);
    return `${newStart} --> ${newEnd}`;
  });
}

function resolveFfsubsyncBin() {
  const localBin = path.join(os.homedir(), '.local', 'bin', 'ffsubsync');
  if (fs.existsSync(localBin)) return localBin;
  return 'ffsubsync';
}

function syncSubWithVideoAudio(srtText, videoPath) {
  if (!srtText || !videoPath || !fs.existsSync(videoPath)) return srtText;
  const rand = Math.random().toString(36).substring(7);
  const tmpIn = path.join('/tmp', `dualsub_in_${Date.now()}_${rand}.srt`);
  const tmpOut = path.join('/tmp', `dualsub_out_${Date.now()}_${rand}.srt`);
  try {
    fs.writeFileSync(tmpIn, srtText, 'utf8');
    execFileSync(resolveFfsubsyncBin(), [videoPath, '-i', tmpIn, '-o', tmpOut], { stdio: 'ignore', timeout: 180000 });
    if (fs.existsSync(tmpOut) && fs.statSync(tmpOut).size > 100) {
      return fs.readFileSync(tmpOut, 'utf8');
    }
  } catch (err) {
    // ffsubsync not installed or failed, fallback to raw text
  } finally {
    try { if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn); } catch (e) {}
    try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch (e) {}
  }
  return srtText;
}

function parseVideoFilename(videoPath) {
  const base = path.basename(videoPath, path.extname(videoPath));
  let season = null;
  let episode = null;
  let type = 'movie';

  const seMatch = base.match(/[sS](\d{1,2})[eE](\d{1,4})|(\d{1,2})x(\d{1,4})/);
  if (seMatch) {
    type = 'series';
    season = parseInt(seMatch[1] || seMatch[3], 10);
    episode = parseInt(seMatch[2] || seMatch[4], 10);
  }

  const epMatch = !seMatch && base.match(/(?: - |[ _][eE])(\d{1,4})(?:[vV]\d)?(?:[ _.\[]|$)/);
  if (epMatch) {
    type = 'series';
    season = 1;
    episode = parseInt(epMatch[1], 10);
  }

  let titleSource = base;
  if (seMatch && typeof seMatch.index === 'number' && seMatch.index > 0) {
    titleSource = base.substring(0, seMatch.index);
  } else if (epMatch && typeof epMatch.index === 'number' && epMatch.index > 0) {
    titleSource = base.substring(0, epMatch.index);
  }

  let clean = titleSource
    .replace(/[\[\(].*?[\]\)]/g, ' ')
    .replace(/[._]/g, ' ')
    .replace(/\b(?:\d+(?:st|nd|rd|th)\s+season|season\s+\d+)\b/gi, ' ')
    .replace(/\b(1080p|720p|2160p|4k|bluray|bdrip|brrip|remux|web-dl|webrip|web|h264|x264|hevc|x265|aac|dts|multi|vostfr|dual|proper|yify|yts|rarbg|extended|unrated|repack|imax|remastered)\b/gi, ' ')
    .replace(/[\s-]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  const yearMatch = clean.match(/\b(19\d\d|20\d\d)\b/);
  let title = clean;
  if (yearMatch) {
    title = clean.substring(0, yearMatch.index + 4).trim();
  }

  const tokens = base.match(/(?:1080p|720p|2160p|4k|bluray|bdrip|brrip|remux|web-dl|webrip|web|yify|yts|hallowed|rarbg|psa|pahe|tigole|extended|unrated|repack|imax|remastered)/gi) || [];
  const releaseHint = tokens.join(' ');

  return { title, type, season, episode, releaseHint };
}

async function searchCinemeta(query, type) {
  const url = `https://v3-cinemeta.strem.io/catalog/${type}/top/search=${encodeURIComponent(query)}.json`;
  try {
    const res = await fetchJson(url);
    return (res && res.metas) ? res.metas : [];
  } catch {
    return [];
  }
}

async function interactiveWizard() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  console.log('\n======================================================');
  console.log('       DualSub: Arabic + Indonesian Downloader        ');
  console.log('   Automatic OpenSubtitles & SubDL Multi-Sync Engine  ');
  console.log('======================================================\n');

  try {
    // 1. Pick category
    console.log('What are you watching?');
    console.log('  [1] Movie');
    console.log('  [2] TV Series / Anime');
    const categoryChoice = await ask(rl, 'Choice', '1');

    const isSeries = categoryChoice === '2';
    const type = isSeries ? 'series' : 'movie';

    // 2. Query title
    const query = await ask(rl, `Enter ${isSeries ? 'Series/Anime' : 'Movie'} name or IMDb ID`);
    if (!query) {
      console.log('Aborted: Title cannot be empty.');
      rl.close();
      return;
    }

    let selectedMeta = null;

    if (/^tt\d+$/.test(query)) {
      selectedMeta = { id: query, name: query, releaseInfo: '' };
    } else {
      console.log(`\nSearching for "${query}"...`);
      const results = await searchCinemeta(query, type);

      if (results.length === 0) {
        console.log(`No results found for "${query}" in ${type}. Searching alternative catalog...`);
        const altType = isSeries ? 'movie' : 'series';
        const altResults = await searchCinemeta(query, altType);
        if (altResults.length > 0) {
          console.log(`Found matches under ${altType}:`);
          altResults.slice(0, 5).forEach((m, idx) => {
            console.log(`  [${idx + 1}] ${m.name} (${m.releaseInfo || 'N/A'}) [${m.id}]`);
          });
          const pick = parseInt(await ask(rl, 'Pick number', '1'), 10) - 1;
          selectedMeta = altResults[pick] || altResults[0];
        } else {
          console.error('Could not find any matches. Please try an exact IMDb ID (e.g. tt0388629).');
          rl.close();
          return;
        }
      } else {
        console.log('\nMatches found:');
        const topResults = results.slice(0, 5);
        topResults.forEach((m, idx) => {
          console.log(`  [${idx + 1}] ${m.name} (${m.releaseInfo || 'N/A'}) [${m.id}]`);
        });
        const pick = parseInt(await ask(rl, 'Pick number', '1'), 10) - 1;
        selectedMeta = topResults[pick] || topResults[0];
      }
    }

    let season = null;
    let episode = null;

    if (isSeries) {
      season = await ask(rl, 'Season number', '1');
      episode = await ask(rl, 'Episode number', '1');
    }

    const releaseHint = await ask(rl, 'Release Hint (e.g. 1080p BluRay YIFY, leave empty if unsure)', '');
    const offsetInput = await ask(rl, 'Audio/Video Offset in seconds (e.g. 15 for Crunchyroll/Toei intro, 0 for none)', '0');
    const offset = parseFloat(offsetInput) || 0;

    rl.close();

    await processDownload({
      type,
      imdbId: selectedMeta.id.replace(/^tt/, ''),
      name: selectedMeta.name,
      season,
      episode,
      primaryLang: 'ara',
      secondaryLang: 'ind',
      releaseHint,
      offset
    });

  } catch (err) {
    rl.close();
    console.error('Wizard error:', err.message);
  }
}

function applyPlexTvArabicSizing(srtText) {
  if (!srtText) return srtText;
  // Scale bold Arabic lines to match Latin Indonesian height 1:1 under Plex inlineass burn-in
  return srtText.replace(/(?<!<font size="34">)<b>([\s\S]*?)<\/b>(?!<\/font>)/g, '<font size="34"><b>$1</b></font>');
}

function getPrimarySidecarSrtPath(videoPath, primaryLang = 'ara') {
  const videoDir = path.dirname(videoPath);
  const videoBase = path.basename(videoPath, path.extname(videoPath));
  const langTag = normalizeLanguageCode(primaryLang) || primaryLang;
  return path.join(videoDir, `${videoBase}.${langTag}.srt`);
}

function derivePrimaryOutputPath(dualOutputPath, primaryLang = 'ara', secondaryLang = 'ind') {
  const langTag = normalizeLanguageCode(primaryLang) || primaryLang;
  const dualSuffix = `.${primaryLang}.${secondaryLang}.srt`;
  if (dualOutputPath.toLowerCase().endsWith(dualSuffix.toLowerCase())) {
    return dualOutputPath.slice(0, -dualSuffix.length) + `.${langTag}.srt`;
  }
  if (dualOutputPath.toLowerCase().endsWith('.srt')) {
    return dualOutputPath.slice(0, -4) + `.${langTag}.srt`;
  }
  return `${dualOutputPath}.${langTag}.srt`;
}

function extractPrimaryFromDualSrt(dualSrt) {
  if (!dualSrt || !_test) return null;
  const cues = _test.parseSrt(dualSrt);
  if (!cues || cues.length === 0) return null;
  const primaryCues = [];
  for (const cue of cues) {
    const lines = String(cue.text || '').split('\n');
    const kept = [];
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('\u203a') || /<font\s+color=['"]#94a3b8['"]/i.test(line)) {
        continue;
      }
      const cleaned = line
        .replace(/<font\s+size="34">/gi, '')
        .replace(/<\/font>/gi, '')
        .replace(/<\/?b>/gi, '')
        .trim();
      if (cleaned) kept.push(cleaned);
    }
    if (kept.length > 0) {
      primaryCues.push({
        id: String(primaryCues.length + 1),
        startTime: cue.startTime,
        endTime: cue.endTime,
        text: kept.join('\n')
      });
    }
  }
  return primaryCues.length > 0 ? _test.formatSrt(primaryCues) : null;
}

async function processDownload({ type, imdbId, name, season, episode, primaryLang, secondaryLang, releaseHint = '', videoPath = null, outputPath, offset = 0, plexTv = false, alsoPrimary = false, skipDualWrite = false }) {
  const isSeries = Boolean(season && episode);
  const titleStr = isSeries 
    ? `${name} S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}` 
    : name;

  console.log(`\n------------------------------------------------------`);
  console.log(`Target: ${titleStr} (tt${imdbId})`);
  console.log(`Tracks: [${primaryLang.toUpperCase()}] Top (Bold) + [${secondaryLang.toUpperCase()}] Bottom (Italic)`);
  if (videoPath) {
    console.log(`Video File: ${videoPath}`);
  }
  if (releaseHint) {
    console.log(`Release Hint: ${releaseHint}`);
  }
  if (offset) {
    console.log(`Offset: ${offset > 0 ? '+' : ''}${offset}s`);
  }
  console.log(`Searching and verifying synchronized subtitles...`);
  console.log(`------------------------------------------------------`);

  try {
    let srt = null;
    let providerSource = '';
    let rawAr = null;
    let rawId = null;

    // 1. Primary: SubDL (both languages), then SubSource, then SubDL+OpenSubtitles hybrid
    if (primaryLang === 'ara' && secondaryLang === 'ind') {
      try {
        const hintLabel = releaseHint ? ` with hint "${releaseHint}"` : '';
        console.log(`Querying SubDL primary provider${hintLabel}...`);
        const subdlRes = await fetchSubDLDualSubtitles(imdbId, type, season, episode, releaseHint, 0.85, { allowHybrid: false });
        if (subdlRes && subdlRes.mergedSrt) {
          srt = subdlRes.mergedSrt;
          rawAr = subdlRes.arabicText;
          rawId = subdlRes.indonesianText;
          providerSource = `SubDL [${subdlRes.arRelease}] + [${subdlRes.idRelease}] (Match Rate: ${(subdlRes.matchRate * 100).toFixed(1)}%)`;
        }
      } catch (subdlErr) {
        console.warn('SubDL primary search note:', subdlErr.message);
      }

      if (!srt || srt.trim().length === 0) {
        try {
          console.log('Querying SubSource secondary provider...');
          const subsourceRes = await fetchSubSourceDualSubtitles(imdbId, type, season, episode, releaseHint, 0.85);
          if (subsourceRes && subsourceRes.mergedSrt) {
            srt = subsourceRes.mergedSrt;
            rawAr = subsourceRes.arabicText;
            rawId = subsourceRes.indonesianText;
            providerSource = `SubSource [${subsourceRes.arRelease}] + [${subsourceRes.idRelease}] (Match Rate: ${(subsourceRes.matchRate * 100).toFixed(1)}%)`;
          }
        } catch (ssErr) {
          console.warn('SubSource search note:', ssErr.message);
        }
      }

      if (!srt || srt.trim().length === 0) {
        try {
          const hybridRes = await fetchSubDLDualSubtitles(imdbId, type, season, episode, releaseHint, 0.85, { allowHybrid: true });
          if (hybridRes && hybridRes.mergedSrt) {
            srt = hybridRes.mergedSrt;
            rawAr = hybridRes.arabicText;
            rawId = hybridRes.indonesianText;
            providerSource = `Hybrid SubDL+OpenSubtitles [${hybridRes.arRelease}] + [${hybridRes.idRelease}] (Match Rate: ${(hybridRes.matchRate * 100).toFixed(1)}%)`;
          }
        } catch (_hybridErr) {}
      }
    }

    // 2. Fallback to OpenSubtitles if SubDL has no match or fails
    if (!srt || srt.trim().length === 0) {
      console.log('SubDL returned no match. Falling back to OpenSubtitles...');
      srt = await generateDynamicSubtitle(
        type,
        imdbId,
        season ? String(season) : null,
        episode ? String(episode) : null,
        primaryLang,
        secondaryLang,
        'dummyMain',
        'dummyTrans'
      );
      if (srt && srt.trim().length > 0) {
        providerSource = 'OpenSubtitles (Fallback)';
      }
    }

    if (!srt || srt.trim().length === 0) {
      console.error(`\nNo matching verified subtitle tracks found for ${titleStr}.`);
      return;
    }

    // 4. Waveform Audio Synchronization via ffsubsync if video file is present
    let primarySrt = null;
    if (videoPath && fs.existsSync(videoPath)) {
      if (rawAr && rawId && _test) {
        console.log(`Synchronizing raw tracks against video audio waveform via ffsubsync...`);
        const syncedAr = syncSubWithVideoAudio(rawAr, videoPath);
        const syncedId = syncSubWithVideoAudio(rawId, videoPath);
        primarySrt = syncedAr;
        const arParsed = _test.parseSrt(syncedAr);
        const idParsed = _test.parseSrt(syncedId);
        if (arParsed && idParsed) {
          const merged = _test.mergeSubtitles(arParsed, idParsed, {
            mainLang: primaryLang,
            transLang: secondaryLang,
            includeUnmatchedTrans: true
          });
          if (merged && merged.length > 0) {
            srt = _test.formatSrt(merged);
            providerSource += ` + Waveform Audio Sync (Match Rate: ${(merged.matchRate * 100).toFixed(1)}%)`;
          }
        }
      } else {
        console.log(`Synchronizing dual subtitle against video audio waveform via ffsubsync...`);
        srt = syncSubWithVideoAudio(srt, videoPath);
        if (alsoPrimary) {
          primarySrt = extractPrimaryFromDualSrt(srt);
        }
        providerSource += ` + Waveform Audio Sync`;
      }
    } else if (alsoPrimary) {
      primarySrt = rawAr || extractPrimaryFromDualSrt(srt);
    }

    if (offset && !isNaN(offset)) {
      console.log(`Applying offset of ${offset > 0 ? '+' : ''}${offset}s...`);
      srt = shiftSrt(srt, offset * 1000);
      if (primarySrt) {
        primarySrt = shiftSrt(primarySrt, offset * 1000);
      }
    }

    if (plexTv) {
      srt = applyPlexTvArabicSizing(srt);
    }

    let finalFile = outputPath;
    if (!finalFile) {
      if (videoPath) {
        const videoDir = path.dirname(videoPath);
        const videoBase = path.basename(videoPath, path.extname(videoPath));
        finalFile = path.join(videoDir, `${videoBase}.${primaryLang}.${secondaryLang}.srt`);
      } else {
        const safeTitle = titleStr.replace(/[^a-zA-Z0-9_\-\. ]/g, '_');
        finalFile = path.join(process.cwd(), `${safeTitle}.${primaryLang}.${secondaryLang}.srt`);
      }
    }

    if (!skipDualWrite) {
      fs.writeFileSync(finalFile, srt, 'utf8');
      console.log(`\nSUCCESS: Dual subtitle generated and synced via ${providerSource}!`);
      console.log(`Saved file: ${finalFile}`);
    }

    if (alsoPrimary && primarySrt && primarySrt.trim().length > 0) {
      const primaryFile = (videoPath && !outputPath)
        ? getPrimarySidecarSrtPath(videoPath, primaryLang)
        : derivePrimaryOutputPath(finalFile, primaryLang, secondaryLang);
      const cleanPrimary = primarySrt.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
      fs.writeFileSync(primaryFile, cleanPrimary, 'utf8');
      console.log(`Saved standalone [${primaryLang.toUpperCase()}] file: ${primaryFile}`);
    }
  } catch (err) {
    console.error(`\nFailed to sync dual subtitles:`, err.message);
  }
}

const VIDEO_EXTENSIONS = new Set(['.mkv', '.mp4', '.avi', '.mov', '.m4v', '.webm']);

function getSidecarSrtPath(videoPath, primaryLang = 'ara', secondaryLang = 'ind') {
  const videoDir = path.dirname(videoPath);
  const videoBase = path.basename(videoPath, path.extname(videoPath));
  return path.join(videoDir, `${videoBase}.${primaryLang}.${secondaryLang}.srt`);
}

function isVideoFile(filePath) {
  if (!filePath) return false;
  const ext = path.extname(filePath).toLowerCase();
  if (!VIDEO_EXTENSIONS.has(ext)) return false;
  const base = path.basename(filePath);
  if (base.startsWith('.') || /\bsample\b/i.test(base)) return false;
  return true;
}

function findVideosInDir(rootDir) {
  const results = [];
  if (!rootDir || !fs.existsSync(rootDir)) return results;

  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_err) {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === '@eaDir' || entry.name === 'node_modules') {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && isVideoFile(fullPath)) {
        results.push(fullPath);
      }
    }
  };

  walk(path.resolve(rootDir));
  results.sort();
  return results;
}

function hasExistingDualSub(videoPath, sidecarPath) {
  if (fs.existsSync(sidecarPath)) return true;
  // Also recognize Radarr/Sonarr normalized .id.srt if it already carries Arabic + Indonesian text
  const arrSidecar = path.join(
    path.dirname(videoPath),
    `${path.basename(videoPath, path.extname(videoPath))}.id.srt`
  );
  if (fs.existsSync(arrSidecar)) {
    try {
      const sample = fs.readFileSync(arrSidecar, 'utf8').slice(0, 8192);
      if (/[\u0600-\u06FF]/.test(sample)) return true;
    } catch (_) {}
  }
  return false;
}

async function processVideoFile(videoPath, opts = {}) {
  const {
    primaryLang = 'ara',
    secondaryLang = 'ind',
    force = false,
    offset = 0,
    noSync = false,
    plexTv = false,
    alsoPrimary = false,
    cinemetaCache = null
  } = opts;

  const sidecarPath = getSidecarSrtPath(videoPath, primaryLang, secondaryLang);
  const primarySidecarPath = alsoPrimary ? getPrimarySidecarSrtPath(videoPath, primaryLang) : null;
  const hasDual = hasExistingDualSub(videoPath, sidecarPath);
  const hasPrimary = !alsoPrimary || fs.existsSync(primarySidecarPath);
  if (!force && hasDual && hasPrimary) {
    console.log(`Skipping (subtitle sidecars already exist): ${path.basename(videoPath)}`);
    return { skipped: true, sidecarPath, primarySidecarPath };
  }

  const parsed = parseVideoFilename(videoPath);
  if (!parsed.title) {
    console.warn(`Could not infer title from filename: ${path.basename(videoPath)}`);
    return { skipped: false, ok: false };
  }

  const type = (parsed.season && parsed.episode) ? 'series' : parsed.type;
  const cacheKey = `${type}:${parsed.title.toLowerCase()}`;
  let results = cinemetaCache && cinemetaCache.has(cacheKey) ? cinemetaCache.get(cacheKey) : null;
  if (!results) {
    results = await searchCinemeta(parsed.title, type);
    if (cinemetaCache) cinemetaCache.set(cacheKey, results);
  }
  if (!results || results.length === 0) {
    console.warn(`Could not resolve "${parsed.title}" on Cinemeta for ${path.basename(videoPath)}`);
    return { skipped: false, ok: false };
  }

  const resolved = results[0];
  const skipDualWrite = !force && hasDual;
  await processDownload({
    type,
    imdbId: resolved.id.replace(/^tt/, ''),
    name: resolved.name,
    season: parsed.season,
    episode: parsed.episode,
    primaryLang,
    secondaryLang,
    releaseHint: parsed.releaseHint,
    videoPath: noSync ? null : videoPath,
    outputPath: sidecarPath,
    offset,
    plexTv,
    alsoPrimary,
    skipDualWrite
  });
  const ok = skipDualWrite ? fs.existsSync(primarySidecarPath) : fs.existsSync(sidecarPath);
  return { skipped: false, ok, sidecarPath, primarySidecarPath };
}

async function runFolderMode(dirPath, opts = {}) {
  const absDir = path.resolve(dirPath);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    console.error(`Error: Directory not found: ${absDir}`);
    process.exit(1);
  }

  const videos = findVideosInDir(absDir);
  console.log(`Scanning ${absDir}: found ${videos.length} video file(s).`);

  let generated = 0;
  let skipped = 0;
  const folderOpts = { ...opts, cinemetaCache: new Map() };
  for (const videoPath of videos) {
    const res = await processVideoFile(videoPath, folderOpts);
    if (res.skipped) skipped++;
    else if (res.ok) generated++;
  }
  console.log(`\nFolder scan complete: ${generated} generated, ${skipped} skipped, ${videos.length} total.`);
}

async function runWatchMode(dirPath, opts = {}) {
  const absDir = path.resolve(dirPath);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    console.error(`Error: Watch directory not found: ${absDir}`);
    process.exit(1);
  }

  await runFolderMode(absDir, opts);
  console.log(`\nWatching ${absDir} for new videos (Jellyfin/Plex sidecar mode)... Press Ctrl+C to stop.`);

  const pendingTimers = new Map();
  const inFlight = new Set();

  const scheduleVideo = (fullPath) => {
    if (!isVideoFile(fullPath) || inFlight.has(fullPath)) return;
    if (pendingTimers.has(fullPath)) {
      clearTimeout(pendingTimers.get(fullPath));
    }
    pendingTimers.set(fullPath, setTimeout(async () => {
      pendingTimers.delete(fullPath);
      if (!fs.existsSync(fullPath) || inFlight.has(fullPath)) return;
      inFlight.add(fullPath);
      try {
        await processVideoFile(fullPath, opts);
      } catch (err) {
        console.error(`Watch error for ${path.basename(fullPath)}:`, err.message);
      } finally {
        inFlight.delete(fullPath);
      }
    }, 4000));
  };

  try {
    fs.watch(absDir, { recursive: true }, (_eventType, filename) => {
      if (!filename) return;
      scheduleVideo(path.join(absDir, filename.toString()));
    });
  } catch (err) {
    console.warn(`Recursive fs.watch unavailable (${err.message}); falling back to 15s polling.`);
    setInterval(() => {
      for (const videoPath of findVideosInDir(absDir)) {
        const sidecar = getSidecarSrtPath(videoPath, opts.primaryLang, opts.secondaryLang);
        const primarySidecar = opts.alsoPrimary ? getPrimarySidecarSrtPath(videoPath, opts.primaryLang) : null;
        if (!hasExistingDualSub(videoPath, sidecar) || (primarySidecar && !fs.existsSync(primarySidecar))) {
          scheduleVideo(videoPath);
        }
      }
    }, 15000);
  }
}

async function main() {
  const args = process.argv.slice(2);

  // If no arguments passed, launch the interactive wizard
  if (args.length === 0) {
    await interactiveWizard();
    return;
  }

  if (args.includes('-h') || args.includes('--help')) {
    console.log(`
DualSub: Arabic + Indonesian Subtitle Downloader

Interactive Mode (Simply run with no arguments):
  dualsub

CLI Flag Mode (Quick one-liners):
  dualsub "<Name or IMDb ID>" [options]
  dualsub -V "/path/to/movie.mp4" [options]
  dualsub --folder "/path/to/Media/Movies" [options]
  dualsub --watch "/path/to/Media" [options]

Options:
  -V, --video <path>      Video file for waveform speech alignment via ffsubsync
  -F, --folder <dir>      Batch-scan folder and generate sidecar .srt files (Jellyfin/Plex)
  -W, --watch <dir>       Watch folder continuously and auto-generate sidecar .srt files
  --force                 Overwrite existing sidecar .srt files in --folder/--watch mode
  --no-sync               Skip ffsubsync waveform alignment
  --plex-tv               Wrap Arabic lines in <font size="34"> for Plex TV burn-in parity
  --also-primary          Also save standalone synced primary-language sidecar (e.g. .ar.srt)
  -s, --season <num>      Season number
  -e, --episode <num>     Episode number
  -r, --release <hint>    Video release hint (e.g. "1080p BluRay YIFY" or "hallowed")
  -O, --offset <sec>      Time offset in seconds (e.g. 15 or -2.5)
  -o, --output <path>     Custom output filename
  -p, --primary <lang>    Primary top language (default: ara)
  -t, --secondary <lang>  Secondary bottom language (default: ind)

Examples:
  dualsub "Spider-Man" -r "1080p BluRay YIFY"
  dualsub -V "/mnt/MyHDD/Movies/Spider Man (2002)/Spider.Man.2002.1080p.mp4"
  dualsub --folder "/mnt/data/Media/Movies"
  dualsub --watch "/mnt/data/Media"
  dualsub "One Piece" -s 1 -e 1 --offset 15
  dualsub "tt0816692"
`);
    return;
  }

  // CLI Flags parsing
  let query = '';
  let videoPath = null;
  let folderPath = null;
  let watchPath = null;
  let force = false;
  let noSync = false;
  let plexTv = false;
  let alsoPrimary = false;
  let season = null;
  let episode = null;
  let releaseHint = '';
  let primaryLang = 'ara';
  let secondaryLang = 'ind';
  let outputPath = null;
  let offset = 0;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-V' || args[i] === '--video') {
      videoPath = path.resolve(args[++i]);
    } else if (args[i] === '-F' || args[i] === '--folder') {
      folderPath = path.resolve(args[++i]);
    } else if (args[i] === '-W' || args[i] === '--watch') {
      watchPath = path.resolve(args[++i]);
    } else if (args[i] === '--force') {
      force = true;
    } else if (args[i] === '--no-sync') {
      noSync = true;
    } else if (args[i] === '--plex-tv') {
      plexTv = true;
    } else if (args[i] === '--also-primary' || args[i] === '--also-ar') {
      alsoPrimary = true;
    } else if (args[i] === '-s' || args[i] === '--season') {
      season = args[++i];
    } else if (args[i] === '-e' || args[i] === '--episode') {
      episode = args[++i];
    } else if (args[i] === '-r' || args[i] === '--release') {
      releaseHint = args[++i];
    } else if (args[i] === '-O' || args[i] === '--offset') {
      offset = parseFloat(args[++i]) || 0;
    } else if (args[i] === '-p' || args[i] === '--primary') {
      primaryLang = args[++i];
    } else if (args[i] === '-t' || args[i] === '--secondary') {
      secondaryLang = args[++i];
    } else if (args[i] === '-o' || args[i] === '--output') {
      outputPath = args[++i];
    } else if (!query) {
      query = args[i];
    }
  }

  if (watchPath) {
    await runWatchMode(watchPath, { primaryLang, secondaryLang, force, offset, noSync, plexTv, alsoPrimary });
    return;
  }

  if (folderPath) {
    await runFolderMode(folderPath, { primaryLang, secondaryLang, force, offset, noSync, plexTv, alsoPrimary });
    return;
  }

  // Auto-detect title and release from video filename if query is empty
  let inferredType = 'movie';
  if (videoPath && !query) {
    const parsed = parseVideoFilename(videoPath);
    query = parsed.title;
    inferredType = parsed.type;
    if (!season && parsed.season) season = parsed.season;
    if (!episode && parsed.episode) episode = parsed.episode;
    if (!releaseHint && parsed.releaseHint) releaseHint = parsed.releaseHint;
  }

  if (!query) {
    console.error('Error: Please specify a movie/series title or provide a valid -V <video_path>.');
    process.exit(1);
  }

  const isSeries = Boolean(episode);
  const type = isSeries ? 'series' : inferredType;

  let resolved = null;
  if (/^tt\d+$/.test(query)) {
    resolved = { id: query, name: query };
  } else {
    const results = await searchCinemeta(query, type);
    if (results.length > 0) {
      resolved = results[0];
    }
  }

  if (!resolved) {
    console.error(`Could not resolve "${query}". Try providing the exact IMDb ID (e.g. tt0816692).`);
    process.exit(1);
  }

  await processDownload({
    type,
    imdbId: resolved.id.replace(/^tt/, ''),
    name: resolved.name,
    season,
    episode,
    primaryLang,
    secondaryLang,
    releaseHint,
    videoPath: noSync ? null : videoPath,
    outputPath: outputPath || (videoPath ? getSidecarSrtPath(videoPath, primaryLang, secondaryLang) : null),
    offset,
    plexTv,
    alsoPrimary
  });
}

if (require.main === module) {
  main();
}

module.exports = {
  parseVideoFilename,
  getSidecarSrtPath,
  getPrimarySidecarSrtPath,
  derivePrimaryOutputPath,
  extractPrimaryFromDualSrt,
  isVideoFile,
  findVideosInDir,
  applyPlexTvArabicSizing
};
