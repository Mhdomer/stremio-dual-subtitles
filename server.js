#!/usr/bin/env node

/**
 * Stremio Dual Subtitles Addon Server
 * Serves the addon with configuration support, analytics, and subtitle caching.
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const https = require('https');
const express = require('express');
const compression = require('compression');
const { getRouter } = require('stremio-addon-sdk');
const { debugServer, sanitizeForLogging } = require('./lib/debug');
const { 
  trackPageView, 
  trackInstall, 
  trackSubtitleRequest, 
  trackSubtitleServed,
  getAnalyticsSummary,
  getPublicStats 
} = require('./lib/analytics');
const { generateStatsHTML, generatePrivacyHTML, generateErrorHTML } = require('./lib/templates');
const { builder, manifest, getSubtitle, storeSubtitle, subtitlesHandler, generateDynamicSubtitle, _test } = require('./addon');
const generateLandingHTML = require('./landingTemplate');
const { parseLangCode } = require('./languages');
const { fetchSubDLDualSubtitles } = require('./lib/subdlProvider');
const { fetchSubSourceDualSubtitles } = require('./lib/subsourceProvider');
const {
  getSharedSubtitle,
  setSharedSubtitle,
  getRoomState,
  setRoomState,
  isEnabled: isRedisEnabled
} = require('./lib/persistence');

// Configuration
const PORT = process.env.PORT || 7000;
const HOST = process.env.HOST || '0.0.0.0';

// Get external URL for manifest
function getExternalUrl(req) {
  if (process.env.EXTERNAL_URL) {
    return process.env.EXTERNAL_URL;
  }
  const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `${protocol}://${host}`;
}

// Get client IP
function getClientIP(req) {
  return (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
    .toString()
    .split(',')[0]
    .trim();
}

// Get manifest with full logo URL
function getManifestWithLogo(req) {
  const baseUrl = getExternalUrl(req);
  return {
    ...manifest,
    logo: manifest.logo.startsWith('http') ? manifest.logo : `${baseUrl}${manifest.logo}`
  };
}

// Create Express app
const app = express();

// Gzip compression
app.use(compression());

// JSON and URL-encoded body parser for API endpoints
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

// CORS middleware
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Expose-Headers', 'X-DualSub-Provider, Content-Disposition');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

// Request logging
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    debugServer.log(`${req.method} ${req.path} - ${res.statusCode} (${duration}ms)`);
  });
  next();
});

// Serve static files with caching
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '1d',
  etag: true
}));

// Basic rate limiter (per IP)
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS || 60000);
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX || 60);
const rateLimitStore = new Map();

app.use((req, res, next) => {
  // Skip rate limiting for static files and health check
  if (req.path.startsWith('/logo') || req.path === '/health') {
    return next();
  }
  
  const ip = getClientIP(req);
  const now = Date.now();

  if (!rateLimitStore.has(ip)) {
    rateLimitStore.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return next();
  }

  const entry = rateLimitStore.get(ip);
  if (now > entry.resetAt) {
    entry.count = 1;
    entry.resetAt = now + RATE_LIMIT_WINDOW_MS;
    return next();
  }

  if (entry.count >= RATE_LIMIT_MAX) {
    const baseUrl = getExternalUrl(req);
    const manifestWithLogo = getManifestWithLogo(req);
    res.status(429).send(generateErrorHTML(429, 'Too many requests', baseUrl, manifestWithLogo));
    return;
  }

  entry.count += 1;
  next();
});

// ============================================================================
// API ENDPOINTS
// ============================================================================

// Analytics tracking endpoint
app.post('/api/track', (req, res) => {
  try {
    const { event, page, mainLang, transLang, contentType } = req.body;
    const ip = getClientIP(req);
    
    switch (event) {
      case 'pageView':
        trackPageView(ip, page);
        break;
      case 'install':
        trackInstall(ip, mainLang, transLang);
        break;
      case 'subtitleRequest':
        trackSubtitleRequest(mainLang, transLang, contentType);
        break;
    }
    
    res.json({ success: true });
  } catch (error) {
    res.json({ success: false });
  }
});

// Public stats API (for landing page auto-refresh)
app.get('/api/stats/public', async (req, res) => {
  try {
    const stats = await getPublicStats();
    // Edge-cache for 30s — keeps Vercel CPU near zero for popular pages
    res.setHeader('Cache-Control', 'public, max-age=10, s-maxage=30, stale-while-revalidate=60');
    res.json(stats);
  } catch (error) {
    res.json({ totalSubtitlesServed: 0, totalInstalls: 0, totalPageViews: 0, uniqueVisitors: 0, topPairs: [], live: false });
  }
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    version: manifest.version,
    uptime: process.uptime()
  });
});

// ============================================================================
// PAGE ROUTES
// ============================================================================

// Landing/configuration page
app.get('/', (req, res) => {
  res.redirect('/configure');
});

app.get('/configure', async (req, res) => {
  const baseUrl = getExternalUrl(req);
  const manifestWithLogo = getManifestWithLogo(req);
  let publicStats;
  try {
    publicStats = await getPublicStats();
  } catch (_) {
    publicStats = { totalSubtitlesServed: 0, totalInstalls: 0, totalPageViews: 0, uniqueVisitors: 0, topPairs: [], live: false };
  }
  const html = generateLandingHTML(manifestWithLogo, baseUrl, publicStats);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});

// Analytics dashboard (protected with secret key)
app.get('/stats', async (req, res) => {
  const analyticsSecret = process.env.ANALYTICS_SECRET;
  
  // If secret is set, require it in query parameter
  if (analyticsSecret && req.query.key !== analyticsSecret) {
    const baseUrl = getExternalUrl(req);
    const manifestWithLogo = getManifestWithLogo(req);
    return res.status(401).send(generateErrorHTML(401, 'Unauthorized', baseUrl, manifestWithLogo));
  }
  
  const baseUrl = getExternalUrl(req);
  const manifestWithLogo = getManifestWithLogo(req);
  const stats = await getAnalyticsSummary();
  const html = generateStatsHTML(stats, baseUrl, manifestWithLogo);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});

// Privacy policy
app.get('/privacy', (req, res) => {
  const baseUrl = getExternalUrl(req);
  const manifestWithLogo = getManifestWithLogo(req);
  const html = generatePrivacyHTML(baseUrl, manifestWithLogo);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});

// ============================================================================
// SEO ROUTES
// ============================================================================

// robots.txt
app.get('/robots.txt', (req, res) => {
  const baseUrl = getExternalUrl(req);
  const robotsTxt = `User-agent: *
Allow: /
Allow: /configure
Allow: /privacy

Disallow: /stats
Disallow: /api/
Disallow: /subtitles/
Disallow: /subs/

Sitemap: ${baseUrl}/sitemap.xml
`;
  res.setHeader('Content-Type', 'text/plain');
  res.send(robotsTxt);
});

// sitemap.xml
app.get('/sitemap.xml', (req, res) => {
  const baseUrl = getExternalUrl(req);
  const today = new Date().toISOString().split('T')[0];
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${baseUrl}/configure</loc>
    <lastmod>${today}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>1.0</priority>
  </url>
  <url>
    <loc>${baseUrl}/privacy</loc>
    <lastmod>${today}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.5</priority>
  </url>
</urlset>`;
  res.setHeader('Content-Type', 'application/xml');
  res.send(sitemap);
});

// ============================================================================
// STREMIO ADDON ROUTES
// ============================================================================

// Serve cached subtitles (legacy/backup)
app.get('/subtitles/:filename', (req, res) => {
  const filename = req.params.filename;
  const cacheKey = filename.replace('.srt', '');
  
  const content = getSubtitle(cacheKey);
  
  if (!content) {
    debugServer.warn(`Subtitle not found in cache: ${cacheKey}`);
    return res.status(404).send('Subtitle not found or expired');
  }
  
  trackSubtitleServed();
  
  res.setHeader('Content-Type', 'text/srt; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=21600');
  res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
  res.send(content);
});

async function resolveSubDLWithCache({
  type,
  imdbId,
  season = null,
  episode = null,
  releaseHint = '',
  variant = 'auto',
  videoParams = {}
}) {
  const cleanId = String(imdbId).replace(/^tt/, '');
  const normHint = (releaseHint || '').toLowerCase().trim();
  const cacheKey = `subdl_${type}_${cleanId}_${season || '0'}_${episode || '0'}_${variant}_${normHint}`;
  const cached = getSubtitle(cacheKey);
  if (cached) {
    debugServer.log(`SubDL cache hit: ${cacheKey}`);
    return { srt: cached, provider: 'subdl-cache' };
  }

  const sharedCached = await getSharedSubtitle(cacheKey);
  if (sharedCached) {
    storeSubtitle(cacheKey, sharedCached);
    debugServer.log(`Shared Redis cache hit: ${cacheKey}`);
    return { srt: sharedCached, provider: 'redis-cache' };
  }

  // 1. Primary: SubDL (both languages)
  let chosen = await fetchSubDLDualSubtitles(
    cleanId,
    type,
    season,
    episode,
    releaseHint,
    0.85,
    { allowHybrid: false, videoParams }
  );

  // 2. Secondary: SubSource (both languages, strong anime and new-release coverage)
  if (!chosen) {
    chosen = await fetchSubSourceDualSubtitles(
      cleanId,
      type,
      season,
      episode,
      releaseHint,
      0.85
    );
  }

  // 3. Hybrid: SubDL single-language + OpenSubtitles missing language
  if (!chosen) {
    chosen = await fetchSubDLDualSubtitles(
      cleanId,
      type,
      season,
      episode,
      releaseHint,
      0.85,
      { allowHybrid: true, videoParams }
    );
  }

  if (!chosen) return null;

  let srt = chosen.mergedSrt || null;
  if (!srt && chosen.arabicText && chosen.indonesianText) {
    const parsedAra = _test.parseSrt(chosen.arabicText);
    const parsedInd = _test.parseSrt(chosen.indonesianText);
    if (parsedAra && parsedInd && parsedAra.length > 0 && parsedInd.length > 0) {
      const merged = _test.mergeSubtitles(parsedAra, parsedInd, {
        mainLang: 'ara',
        transLang: 'ind',
        includeUnmatchedTrans: true
      });
      if (merged && merged.length > 0) {
        srt = _test.formatSrt(merged);
      }
    }
  }

  if (!srt) return null;

  storeSubtitle(cacheKey, srt);
  setSharedSubtitle(cacheKey, srt).catch(() => {});
  const provider = chosen.provider === 'subsource'
    ? 'subsource'
    : (chosen.hybrid ? 'subdl-hybrid' : 'subdl');
  debugServer.log(`Generated dual subtitles via ${provider} (${chosen.arRelease} + ${chosen.idRelease})`);
  return { srt, provider };
}

// Dynamic subtitle generation (serverless-compatible)
// URL format: /subs/:type/:imdbId/:season/:episode/:mainLang/:transLang/:mainSubId/:transSubId.srt
app.get('/subs/:type/:imdbId/:season/:episode/:mainLang/:transLang/:mainSubId/:transSubId.srt', async (req, res) => {
  const { type, imdbId, season, episode, mainLang, transLang, mainSubId, transSubId } = req.params;

  // Optional video matching params (forwarded as query-string by the
  // subtitles handler). These help OpenSubtitles pick the right
  // release variant for the specific video.
  const videoParams = {
    filename: req.query && req.query.filename ? req.query.filename : undefined,
    videoSize: req.query && req.query.videoSize ? req.query.videoSize : undefined,
    videoHash: req.query && req.query.videoHash ? req.query.videoHash : undefined
  };
  
  debugServer.log(`Dynamic subtitle request: ${type}/${imdbId} ${mainLang}+${transLang}`);
  
  try {
    let content = null;
    let provider = 'opensubtitles';
    const normSeason = season && season !== '0' && season !== 'null' ? season : null;
    const normEpisode = episode && episode !== '0' && episode !== 'null' ? episode : null;
    const forceOpenSubtitles = typeof mainSubId === 'string' && mainSubId.startsWith('os_');

    if (mainLang === 'ara' && transLang === 'ind' && !forceOpenSubtitles) {
      let variant = 'auto';
      let releaseHint = videoParams.filename || '';

      if (mainSubId === 'subdl' && transSubId === 'bluray') {
        variant = 'bluray';
        releaseHint = 'bluray bdrip brrip remux';
      } else if (mainSubId === 'subdl' && transSubId === 'web') {
        variant = 'web';
        releaseHint = 'webdl webrip web';
      }

      const subdlHit = await resolveSubDLWithCache({
        type,
        imdbId,
        season: normSeason,
        episode: normEpisode,
        releaseHint,
        variant,
        videoParams
      });
      if (subdlHit && subdlHit.srt) {
        content = subdlHit.srt;
        provider = subdlHit.provider;
      }
    }

    if (!content) {
      const osMainId = forceOpenSubtitles ? mainSubId.slice(3) : mainSubId;
      content = await generateDynamicSubtitle(
        type, imdbId, season, episode, mainLang, transLang, osMainId, transSubId, videoParams
      );
      provider = 'opensubtitles';
    }
    
    if (!content) {
      debugServer.warn('Could not generate dynamic subtitle');
      return res.status(404).send('Subtitle generation failed');
    }

    if (req.query && req.query.offset) {
      const offsetMs = parseFloat(req.query.offset) * 1000;
      if (!isNaN(offsetMs) && offsetMs !== 0) {
        content = shiftSrt(content, offsetMs);
      }
    }
    
    trackSubtitleServed();

    res.setHeader('Content-Type', 'text/srt; charset=utf-8');
    res.setHeader('X-DualSub-Provider', provider);
    // s-maxage tells Vercel's edge to cache for 6h; stale-while-revalidate
    // lets a stale copy serve while we regenerate in the background.
    // The function only runs again every 6h per (URL, edge node), which
    // is the single biggest Active CPU saving on this addon.
    res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=21600, stale-while-revalidate=86400');
    res.setHeader('Content-Disposition', `inline; filename="dual_${mainLang}_${transLang}.srt"`);
    res.send(content);
  } catch (error) {
    debugServer.error('Dynamic subtitle error:', error.message);
    res.status(500).send('Internal server error');
  }
});

// Configuration-specific configure page (redirect to main configure)
app.get('/:config/configure', (req, res) => {
  res.redirect('/configure');
});

// Configuration-specific manifest
app.get('/:config/manifest.json', (req, res) => {
  try {
    const configParam = decodeURIComponent(req.params.config);
    const [mainLang, transLang] = configParam.split('|');
    
    if (!mainLang || !transLang) {
      return res.status(400).json({ error: 'Invalid configuration' });
    }

    const mainCode = parseLangCode(mainLang);
    const transCode = parseLangCode(transLang);
    const baseUrl = getExternalUrl(req);

    // Create configured manifest
    const configuredManifest = {
      ...manifest,
      id: `${manifest.id}.${mainCode}.${transCode}`,
      name: `${manifest.name} (${mainCode.toUpperCase()}+${transCode.toUpperCase()})`,
      logo: manifest.logo.startsWith('http') ? manifest.logo : `${baseUrl}${manifest.logo}`,
      behaviorHints: {
        ...manifest.behaviorHints,
        configurationRequired: false
      }
    };

    res.json(configuredManifest);
  } catch (error) {
    debugServer.error('Error generating manifest:', sanitizeForLogging(error.message));
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Configuration-specific subtitles handler
app.get('/:config/subtitles/:type/:id/:extra?.json', async (req, res) => {
  try {
    const configParam = decodeURIComponent(req.params.config);
    const [mainLang, transLang] = configParam.split('|');
    
    if (!mainLang || !transLang) {
      return res.status(400).json({ subtitles: [] });
    }

    const { type, id } = req.params;
    const extra = req.params.extra ? parseExtra(req.params.extra) : {};

    const config = {
      mainLang,
      transLang
    };

    trackSubtitleRequest(parseLangCode(mainLang), parseLangCode(transLang), type, id);
    debugServer.log(`Subtitle request: ${type}/${id}, langs: ${parseLangCode(mainLang)}+${parseLangCode(transLang)}`);

    const result = await subtitlesHandler({ type, id, extra, config });
    
    // Replace placeholder URL with actual server URL
    const baseUrl = getExternalUrl(req);
    if (result.subtitles) {
      result.subtitles = result.subtitles.map(sub => ({
        ...sub,
        url: sub.url.replace('{{ADDON_URL}}', baseUrl)
      }));
    }

    // Manifest-style response is essentially deterministic for a given
    // (config, type, id) for at least an hour — Stremio polls this on
    // every play and resume, so caching it on Vercel's edge is a major
    // CPU saving for popular titles. We use a short max-age for the
    // browser/Stremio (so config changes propagate fast) but a longer
    // s-maxage on the edge.
    res.setHeader('Cache-Control', 'public, max-age=600, s-maxage=3600, stale-while-revalidate=21600');
    res.json(result);
  } catch (error) {
    debugServer.error('Error handling subtitle request:', sanitizeForLogging(error.message));
    res.json({ subtitles: [] });
  }
});

// Parse extra parameters from URL
function parseExtra(extraStr) {
  const extra = {};
  if (!extraStr) return extra;

  // Stremio passes addon extras as a path segment (not a real query
  // string). Older formats use dots as separators. The tricky bit is
  // filenames themselves contain dots, so we must only replace dots
  // that appear *before a known key= sequence*.
  const normalized = extraStr.replace(
    /\.(?=(?:videoHash|videoSize|filename|imdbId|season|episode)=)/g,
    '&'
  );

  // Now we can safely parse via URLSearchParams (handles URL encoding
  // and dotted filenames).
  const params = new URLSearchParams(normalized);
  for (const [key, value] of params.entries()) {
    if (key && value != null) extra[key] = value;
  }

  return extra;
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
      });
    }).on('error', reject);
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

// Web downloader page for iPad and mobile browsers
app.get('/download', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>DualSub: Arabic + Indonesian Downloader</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; padding: 24px 16px; display: flex; justify-content: center; }
    .card { width: 100%; max-width: 500px; background: #1e293b; border-radius: 20px; padding: 28px 20px; box-shadow: 0 10px 30px rgba(0,0,0,0.6); }
    h1 { font-size: 1.5rem; color: #c084fc; margin-bottom: 6px; text-align: center; }
    p.desc { font-size: 0.9rem; color: #94a3b8; text-align: center; margin-bottom: 20px; }
    .tabs { display: flex; gap: 8px; margin-bottom: 20px; background: #0f172a; padding: 4px; border-radius: 12px; }
    .tab-btn { flex: 1; padding: 10px; background: transparent; border: none; border-radius: 8px; color: #94a3b8; font-weight: 600; font-size: 0.9rem; cursor: pointer; transition: all 0.2s; }
    .tab-btn.active { background: #7c3aed; color: #fff; }
    .group { margin-bottom: 16px; }
    label { display: block; font-size: 0.85rem; font-weight: 600; color: #cbd5e1; margin-bottom: 8px; }
    input, select { width: 100%; padding: 14px; background: #0f172a; border: 1px solid #334155; border-radius: 12px; color: #f8fafc; font-size: 1rem; }
    input[type="file"] { padding: 10px; cursor: pointer; }
    input:focus, select:focus { outline: none; border-color: #a855f7; }
    .row { display: flex; gap: 12px; }
    .row > div { flex: 1; }
    button.submit-btn { width: 100%; padding: 16px; background: #7c3aed; color: #fff; font-size: 1.05rem; font-weight: 700; border: none; border-radius: 14px; cursor: pointer; margin-top: 10px; transition: transform 0.1s, background 0.2s; }
    button.submit-btn:active { transform: scale(0.98); background: #6d28d9; }
    .info { margin-top: 24px; padding: 16px; background: #0f172a; border-radius: 12px; font-size: 0.85rem; color: #94a3b8; line-height: 1.5; border-left: 4px solid #7c3aed; }
    .info b { color: #f1f5f9; }
    .status-msg { margin-top: 12px; font-size: 0.9rem; text-align: center; color: #f87171; display: none; }
  </style>
</head>
<body>
  <div class="card">
    <h1>DualSub Downloader</h1>
    <p class="desc">Synced Arabic (Top) + Indonesian (Bottom) for VLC</p>
    
    <div class="tabs">
      <button class="tab-btn active" id="tabAutoBtn" onclick="switchTab('auto')">🔍 Auto Search</button>
      <button class="tab-btn" id="tabMergeBtn" onclick="switchTab('merge')">⚡ Merge 2 Files</button>
    </div>

    <!-- TAB 1: Auto Search OpenSubtitles -->
    <div id="tabAuto">
      <form action="/api/get-srt" method="GET">
        <div class="group">
          <label>Type</label>
          <select name="type" id="type" onchange="toggleEp(this.value)">
            <option value="movie">Movie</option>
            <option value="series">TV Series / Anime</option>
          </select>
        </div>
        <div class="group">
          <label>Title or IMDb ID</label>
          <input type="text" name="q" placeholder="e.g. One Piece, Interstellar, tt0816692" required autofocus>
        </div>
        <div class="row" id="epRow" style="display: none;">
          <div class="group">
            <label>Season</label>
            <input type="number" name="s" value="1" min="1">
          </div>
          <div class="group">
            <label>Episode</label>
            <input type="number" name="e" value="1" min="1">
          </div>
        </div>
        <div class="group">
          <label>Offset / Delay in Seconds (Optional, e.g. 15 or -2.5)</label>
          <input type="number" step="0.1" name="offset" value="0" placeholder="0 (e.g. 15 for Crunchyroll/Toei intro)">
        </div>
        <button type="submit" class="submit-btn">Download Dual Sub (.srt)</button>
      </form>
    </div>

    <!-- TAB 2: Merge 2 Local Subtitle Files -->
    <div id="tabMerge" style="display: none;">
      <form id="mergeForm" onsubmit="handleManualMerge(event)">
        <div class="group">
          <label>Movie / Episode Name (Optional)</label>
          <input type="text" id="mergeTitle" placeholder="e.g. Haikyu The Dumpster Battle">
        </div>
        <div class="group">
          <label>1. Arabic Subtitle File (.srt or .vtt)</label>
          <input type="file" id="arabicFile" accept=".srt,.vtt,.txt" required>
        </div>
        <div class="group">
          <label>2. Indonesian Subtitle File (.srt or .vtt)</label>
          <input type="file" id="indonesianFile" accept=".srt,.vtt,.txt" required>
        </div>
        <div class="group">
          <label>Offset / Delay in Seconds (Optional, e.g. 15 or -2.5)</label>
          <input type="number" step="0.1" id="mergeOffset" value="0" placeholder="0 (e.g. 15 for Crunchyroll/Toei intro)">
        </div>
        <button type="submit" id="mergeSubmitBtn" class="submit-btn">Align, Merge & Download (.srt)</button>
        <div id="statusMsg" class="status-msg"></div>
      </form>
    </div>

    <div class="info">
      💡 <b>How to load in VLC on iPad:</b><br>
      1. Download the dual sub above.<br>
      2. While your video plays in VLC, tap the <b>Subtitles</b> icon.<br>
      3. Tap <b>Add subtitle file...</b> and pick this file from iPad <i>Downloads</i>.
    </div>
  </div>

  <script>
    function switchTab(tab) {
      if (tab === 'auto') {
        document.getElementById('tabAuto').style.display = 'block';
        document.getElementById('tabMerge').style.display = 'none';
        document.getElementById('tabAutoBtn').classList.add('active');
        document.getElementById('tabMergeBtn').classList.remove('active');
      } else {
        document.getElementById('tabAuto').style.display = 'none';
        document.getElementById('tabMerge').style.display = 'block';
        document.getElementById('tabAutoBtn').classList.remove('active');
        document.getElementById('tabMergeBtn').classList.add('active');
      }
    }

    function toggleEp(val) {
      document.getElementById('epRow').style.display = val === 'series' ? 'flex' : 'none';
    }

    function readFileText(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsText(file);
      });
    }

    async function handleManualMerge(e) {
      e.preventDefault();
      const status = document.getElementById('statusMsg');
      const btn = document.getElementById('mergeSubmitBtn');
      status.style.display = 'none';
      
      const fileAra = document.getElementById('arabicFile').files[0];
      const fileInd = document.getElementById('indonesianFile').files[0];
      const title = document.getElementById('mergeTitle').value.trim() || 'Merged_DualSub';

      if (!fileAra || !fileInd) {
        status.innerText = 'Please select both subtitle files.';
        status.style.display = 'block';
        return;
      }

      btn.disabled = true;
      btn.innerText = 'Syncing & Merging...';

      try {
        const arabicText = await readFileText(fileAra);
        const indonesianText = await readFileText(fileInd);

        const offset = parseFloat(document.getElementById('mergeOffset').value || 0);

        const resp = await fetch('/api/merge-raw', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ arabicText, indonesianText, titleName: title, offset })
        });

        if (!resp.ok) {
          const errMsg = await resp.text();
          throw new Error(errMsg || 'Merge failed on server');
        }

        const blob = await resp.blob();
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = title.replace(/[^a-zA-Z0-9_\\-\\.]/g, '_') + '.ara.ind.srt';
        document.body.appendChild(a);
        a.click();
        window.URL.revokeObjectURL(url);
        a.remove();

        btn.innerText = 'Downloaded! Merge Another';
      } catch (err) {
        status.innerText = 'Error: ' + err.message;
        status.style.display = 'block';
        btn.innerText = 'Align, Merge & Download (.srt)';
      } finally {
        btn.disabled = false;
      }
    }
  </script>
</body>
</html>`);
});

// Raw file merge endpoint for custom uploaded subtitles
app.post('/api/merge-raw', (req, res) => {
  try {
    const { arabicText, indonesianText, titleName, offset } = req.body;
    if (!arabicText || !indonesianText) {
      return res.status(400).send('Both Arabic and Indonesian subtitle files are required.');
    }

    const parsedMain = _test.parseSrt(arabicText);
    const parsedTrans = _test.parseSrt(indonesianText);

    if (!parsedMain || parsedMain.length === 0) {
      return res.status(400).send('Could not parse the Arabic subtitle file.');
    }
    if (!parsedTrans || parsedTrans.length === 0) {
      return res.status(400).send('Could not parse the Indonesian subtitle file.');
    }

    const merged = _test.mergeSubtitles(parsedMain, parsedTrans, { mainLang: 'ara', transLang: 'ind' });
    if (!merged || merged.length === 0) {
      return res.status(400).send('Failed to align and merge subtitle timestamps.');
    }

    let srt = _test.formatSrt(merged);
    const offsetMs = parseFloat(offset || 0) * 1000;
    if (!isNaN(offsetMs) && offsetMs !== 0) {
      srt = shiftSrt(srt, offsetMs);
    }

    const safeTitle = (titleName || 'DualSub').replace(/[^a-zA-Z0-9_\-\. ]/g, '_');
    const filename = `${safeTitle}.ara.ind.srt`;

    res.setHeader('Content-Type', 'text/srt; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(srt);
  } catch (err) {
    debugServer.error('api/merge-raw error:', err.message);
    res.status(500).send('Error merging subtitles: ' + err.message);
  }
});

app.get('/api/get-srt', async (req, res) => {
  const query = req.query.q ? req.query.q.trim() : '';
  const type = req.query.type === 'series' ? 'series' : 'movie';
  const season = req.query.s && req.query.s.trim() !== '' ? req.query.s.trim() : null;
  const episode = req.query.e && req.query.e.trim() !== '' ? req.query.e.trim() : (type === 'series' ? '1' : null);
  const offset = parseFloat(req.query.offset || 0);
  
  if (!query) {
    return res.status(400).send('Query parameter "q" is required');
  }

  try {
    let imdbId = '';
    let titleName = query;

    if (/^tt\d+$/.test(query)) {
      imdbId = query.replace(/^tt/, '');
    } else {
      const searchUrl = `https://v3-cinemeta.strem.io/catalog/${type}/top/search=${encodeURIComponent(query)}.json`;
      const searchRes = await fetchJson(searchUrl);
      if (searchRes && searchRes.metas && searchRes.metas.length > 0) {
        imdbId = searchRes.metas[0].id.replace(/^tt/, '');
        titleName = searchRes.metas[0].name;
      } else {
        return res.status(404).send(`Could not find IMDb match for "${query}"`);
      }
    }

    const rawHint = (req.query.release || req.query.hint || '').trim();
    const releaseHint = /^tt\d+$/i.test(rawHint) ? '' : rawHint;
    let srt = null;
    let provider = 'opensubtitles';

    const subdlHit = await resolveSubDLWithCache({
      type,
      imdbId,
      season,
      episode,
      releaseHint,
      variant: 'api'
    });
    if (subdlHit && subdlHit.srt) {
      srt = subdlHit.srt;
      provider = subdlHit.provider;
    }

    if (!srt) {
      debugServer.log(`SubDL has no matches for ${imdbId}, falling back to OpenSubtitles...`);
      srt = await generateDynamicSubtitle(
        type, imdbId, season, episode, 'ara', 'ind', 'dummyMain', 'dummyTrans'
      );
      provider = 'opensubtitles';
    }

    if (!srt) {
      return res.status(404).send('No subtitles could be aligned or found on SubDL, SubSource, or OpenSubtitles.');
    }

    if (!isNaN(offset) && offset !== 0) {
      srt = shiftSrt(srt, offset * 1000);
    }

    const seasonTag = season ? `S${String(season).padStart(2, '0')}` : '';
    const filePrefix = type === 'series' ? `${titleName}_${seasonTag}E${String(episode).padStart(2, '0')}` : titleName;
    const filename = `${filePrefix.replace(/[^a-zA-Z0-9_\-\. ]/g, '_')}.ara.ind.srt`;

    res.setHeader('Content-Type', 'text/srt; charset=utf-8');
    res.setHeader('X-DualSub-Provider', provider);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(srt);
  } catch (err) {
    debugServer.error('api/get-srt error:', err.message);
    res.status(500).send('Error generating subtitle: ' + err.message);
  }
});

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_RE = /^[A-Z0-9]{4,8}$/;

function generateRoomCode() {
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += ROOM_ALPHABET[Math.floor(Math.random() * ROOM_ALPHABET.length)];
  }
  return code;
}

app.post('/api/room', async (req, res) => {
  try {
    let code = generateRoomCode();
    for (let attempt = 0; attempt < 5; attempt++) {
      const existing = await getRoomState(code);
      if (!existing) break;
      code = generateRoomCode();
    }

    const now = Date.now();
    const state = {
      code,
      version: 1,
      playing: false,
      currentTime: 0,
      offsetSec: 0,
      subtitle: null,
      updatedBy: req.body && req.body.clientId ? String(req.body.clientId).slice(0, 64) : 'host',
      updatedAt: now
    };
    await setRoomState(code, state);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, code, state, serverTime: now, sharedRedis: isRedisEnabled() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/room/:code', async (req, res) => {
  const code = String(req.params.code || '').toUpperCase().trim();
  if (!ROOM_CODE_RE.test(code)) {
    return res.status(400).json({ ok: false, error: 'Invalid room code' });
  }
  const state = await getRoomState(code);
  res.setHeader('Cache-Control', 'no-store');
  if (!state) {
    return res.status(404).json({ ok: false, error: 'Room not found or expired' });
  }
  res.json({ ok: true, state, serverTime: Date.now() });
});

app.post('/api/room/:code', async (req, res) => {
  const code = String(req.params.code || '').toUpperCase().trim();
  if (!ROOM_CODE_RE.test(code)) {
    return res.status(400).json({ ok: false, error: 'Invalid room code' });
  }

  const existing = (await getRoomState(code)) || {
    code,
    version: 0,
    playing: false,
    currentTime: 0,
    offsetSec: 0,
    subtitle: null,
    updatedBy: 'unknown',
    updatedAt: Date.now()
  };

  const body = req.body || {};
  const now = Date.now();
  const next = {
    code,
    version: (existing.version || 0) + 1,
    playing: typeof body.playing === 'boolean' ? body.playing : existing.playing,
    currentTime: typeof body.currentTime === 'number' && isFinite(body.currentTime)
      ? Math.max(0, body.currentTime)
      : existing.currentTime,
    offsetSec: typeof body.offsetSec === 'number' && isFinite(body.offsetSec)
      ? Math.round(body.offsetSec * 10) / 10
      : existing.offsetSec,
    subtitle: body.subtitle !== undefined ? body.subtitle : existing.subtitle,
    updatedBy: body.clientId ? String(body.clientId).slice(0, 64) : existing.updatedBy,
    updatedAt: now
  };

  await setRoomState(code, next);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, state: next, serverTime: now });
});

// Default manifest (without config - redirects to configure)
app.get('/manifest.json', (req, res) => {
  const manifestWithLogo = getManifestWithLogo(req);
  res.json(manifestWithLogo);
});

// Mount addon routes for non-configured requests
const addonInterface = builder.getInterface();
app.use(getRouter(addonInterface));

// ============================================================================
// ERROR HANDLING
// ============================================================================

// 404 handler
app.use((req, res) => {
  const baseUrl = getExternalUrl(req);
  const manifestWithLogo = getManifestWithLogo(req);
  res.status(404).send(generateErrorHTML(404, 'Page not found', baseUrl, manifestWithLogo));
});

// Error handling
app.use((err, req, res, next) => {
  debugServer.error('Server error:', sanitizeForLogging(err && err.message ? err.message : err));
  const baseUrl = getExternalUrl(req);
  const manifestWithLogo = getManifestWithLogo(req);
  res.status(500).send(generateErrorHTML(500, 'Internal server error', baseUrl, manifestWithLogo));
});

// ============================================================================
// SERVER STARTUP
// ============================================================================

// Start server only if not running on Vercel (Vercel handles this automatically)
if (!process.env.VERCEL) {
  app.listen(PORT, HOST, () => {
    debugServer.log('Dual Subtitles Addon Started');
    debugServer.log(`Local: http://localhost:${PORT}/configure`);
    debugServer.log(`Network: http://${HOST === '0.0.0.0' ? '<your-ip>' : HOST}:${PORT}/configure`);
    debugServer.log(`Manifest: http://localhost:${PORT}/manifest.json`);
    debugServer.log(`Analytics: http://localhost:${PORT}/stats`);
  });
}

// Export for Vercel
module.exports = app;
