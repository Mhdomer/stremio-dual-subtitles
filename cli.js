#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const https = require('https');
const readline = require('readline');
const { execSync } = require('child_process');

// Determine dual-subtitles repo path dynamically across CachyOS and Debian
const candidatePaths = [
  '/mnt/data/github repos/stremio-dual-subtitles-master',
  '/home/mhdomar/stremio-dual-subtitles-master',
  path.join(__dirname, '..')
];
const repoPath = candidatePaths.find(p => fs.existsSync(path.join(p, 'addon.js'))) || candidatePaths[0];

const { generateDynamicSubtitle, _test } = require(path.join(repoPath, 'addon.js'));
const { fetchSubDLDualSubtitles } = require(path.join(repoPath, 'lib/subdlProvider.js'));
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

function syncSubWithVideoAudio(srtText, videoPath) {
  if (!srtText || !videoPath || !fs.existsSync(videoPath)) return srtText;
  const rand = Math.random().toString(36).substring(7);
  const tmpIn = path.join('/tmp', `dualsub_in_${Date.now()}_${rand}.srt`);
  const tmpOut = path.join('/tmp', `dualsub_out_${Date.now()}_${rand}.srt`);
  try {
    fs.writeFileSync(tmpIn, srtText, 'utf8');
    execSync(`ffsubsync "${videoPath}" -i "${tmpIn}" -o "${tmpOut}"`, { stdio: 'ignore', timeout: 180000 });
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

  const seMatch = base.match(/[sS](\d{1,2})[eE](\d{1,2})|(\d{1,2})x(\d{1,2})/);
  if (seMatch) {
    type = 'series';
    season = parseInt(seMatch[1] || seMatch[3], 10);
    episode = parseInt(seMatch[2] || seMatch[4], 10);
  }

  const epMatch = !seMatch && base.match(/(?: - |[ _][eE])(\d{1,3})(?:[vV]\d)?(?:[ _\.]|$)/);
  if (epMatch) {
    type = 'series';
    season = 1;
    episode = parseInt(epMatch[1], 10);
  }

  let clean = base
    .replace(/[\[\(].*?[\]\)]/g, ' ')
    .replace(/\b(1080p|720p|2160p|4k|bluray|bdrip|brrip|remux|web-dl|webrip|web|h264|x264|hevc|x265|aac|dts|yify|yts|rarbg)\b/gi, ' ')
    .replace(/[._]/g, ' ')
    .trim();

  const yearMatch = clean.match(/\b(19\d\d|20\d\d)\b/);
  let title = clean;
  if (yearMatch) {
    title = clean.substring(0, yearMatch.index + 4).trim();
  }

  const tokens = base.match(/(?:1080p|720p|2160p|4k|bluray|bdrip|brrip|remux|web-dl|webrip|web|yify|yts|hallowed|rarbg|psa|pahe|tigole)/gi) || [];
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

async function processDownload({ type, imdbId, name, season, episode, primaryLang, secondaryLang, releaseHint = '', videoPath = null, outputPath, offset = 0 }) {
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

    // 1. If releaseHint is provided or preferred, search SubDL first
    if (releaseHint) {
      try {
        console.log(`Matching release "${releaseHint}" on SubDL...`);
        const subdlRes = await fetchSubDLDualSubtitles(imdbId, type, season, episode, releaseHint, 0.50);
        if (subdlRes && subdlRes.mergedSrt) {
          srt = subdlRes.mergedSrt;
          rawAr = subdlRes.arabicText;
          rawId = subdlRes.indonesianText;
          providerSource = `SubDL [${subdlRes.arRelease}] + [${subdlRes.idRelease}] (Match Rate: ${(subdlRes.matchRate * 100).toFixed(1)}%)`;
        }
      } catch (subdlErr) {
        console.warn('SubDL primary search note:', subdlErr.message);
      }
    }

    // 2. Query OpenSubtitles if not already matched
    if (!srt || srt.trim().length === 0) {
      console.log('Querying OpenSubtitles streams and checking dialogue alignment...');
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
        providerSource = 'OpenSubtitles';
      }
    }

    // 3. Fallback to SubDL without strict hint if OpenSubtitles produced nothing
    if (!srt || srt.trim().length === 0) {
      console.log('OpenSubtitles has no tracks. Querying SubDL fallback pool...');
      try {
        const subdlRes = await fetchSubDLDualSubtitles(imdbId, type, season, episode, releaseHint || '', 0.40);
        if (subdlRes && subdlRes.mergedSrt) {
          srt = subdlRes.mergedSrt;
          rawAr = subdlRes.arabicText;
          rawId = subdlRes.indonesianText;
          providerSource = `SubDL Fallback [${subdlRes.arRelease}] + [${subdlRes.idRelease}] (Match Rate: ${(subdlRes.matchRate * 100).toFixed(1)}%)`;
        }
      } catch (subdlErr) {
        console.warn('SubDL fallback error:', subdlErr.message);
      }
    }

    if (!srt || srt.trim().length === 0) {
      console.error(`\nNo matching verified subtitle tracks found for ${titleStr}.`);
      return;
    }

    // 4. Waveform Audio Synchronization via ffsubsync if video file is present
    if (videoPath && fs.existsSync(videoPath)) {
      if (rawAr && rawId && _test) {
        console.log(`Synchronizing raw tracks against video audio waveform via ffsubsync...`);
        const syncedAr = syncSubWithVideoAudio(rawAr, videoPath);
        const syncedId = syncSubWithVideoAudio(rawId, videoPath);
        const arParsed = _test.parseSrt(syncedAr);
        const idParsed = _test.parseSrt(syncedId);
        if (arParsed && idParsed) {
          const merged = _test.mergeSubtitles(arParsed, idParsed, { mainLang: primaryLang, transLang: secondaryLang });
          if (merged && merged.length > 0) {
            srt = _test.formatSrt(merged);
            providerSource += ` + Waveform Audio Sync (Match Rate: ${(merged.matchRate * 100).toFixed(1)}%)`;
          }
        }
      } else {
        console.log(`Synchronizing dual subtitle against video audio waveform via ffsubsync...`);
        srt = syncSubWithVideoAudio(srt, videoPath);
        providerSource += ` + Waveform Audio Sync`;
      }
    }

    if (offset && !isNaN(offset)) {
      console.log(`Applying offset of ${offset > 0 ? '+' : ''}${offset}s...`);
      srt = shiftSrt(srt, offset * 1000);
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

    fs.writeFileSync(finalFile, srt, 'utf8');
    console.log(`\nSUCCESS: Dual subtitle generated and synced via ${providerSource}!`);
    console.log(`Saved file: ${finalFile}`);
  } catch (err) {
    console.error(`\nFailed to sync dual subtitles:`, err.message);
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

Options:
  -V, --video <path>      Video file for waveform speech alignment via ffsubsync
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
  dualsub "The Dark Knight" -r "1080p BluRay"
  dualsub "One Piece" -s 1 -e 1 --offset 15
  dualsub "tt0816692"
`);
    return;
  }

  // CLI Flags parsing
  let query = '';
  let videoPath = null;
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

  const isSeries = Boolean(season && episode);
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
    videoPath,
    outputPath,
    offset
  });
}

main();
