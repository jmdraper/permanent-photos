/**
 * generate-combined-gallery.mjs
 *
 * Fetches photos from Permanent.org and galleries from Flickr,
 * merges them by year, and outputs combined-gallery.json.
 *
 * Permanent albums must be organised in year-named root folders (2026, 2025, etc.)
 * Flickr galleries must have a "year" field in flickr-galleries-config.json.
 * A Flickr gallery with "photoUrls" gets its photos resolved via oEmbed so the
 * widget can show them in its own lightbox; without it the tile links to Flickr.
 *
 * USAGE:
 *   PERMANENT_TOKEN="eyJ..." PERMANENT_FOLDER_ID=232580 node generate-combined-gallery.mjs
 */

import { getFolder } from '@permanentorg/sdk';
import { readFileSync, writeFileSync, existsSync } from 'fs';

const TOKEN     = process.env.PERMANENT_TOKEN;
const FOLDER_ID = parseInt(process.env.PERMANENT_FOLDER_ID || '', 10);
const FLICKR_CONFIG = './flickr-galleries-config.json';
const OUTPUT    = './combined-gallery.json';
const IMAGE_TYPE = 'type.record.image';

// Exit codes: 0 = success, 2 = token expired/rejected, 1 = any other failure.
// The workflow maps 2 → Homey tag=token_expired, anything else → tag=script_error.
const EXIT_TOKEN = 2;

if (!TOKEN)     { console.error('Error: PERMANENT_TOKEN not set'); process.exit(EXIT_TOKEN); }
if (!FOLDER_ID) { console.error('Error: PERMANENT_FOLDER_ID not set'); process.exit(1); }

// ── Token expiry pre-check ────────────────────────────────────────────────────
// The token is a JWT; read its `exp` claim so an expired token is reported as
// such rather than as a generic failure. Logs the expiry date (not the token).
function tokenExpiry(jwt) {
  try {
    const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
    return typeof payload.exp === 'number' ? new Date(payload.exp * 1000) : null;
  } catch { return null; }
}
const EXPIRES = tokenExpiry(TOKEN);
if (EXPIRES) {
  const daysLeft = (EXPIRES - Date.now()) / 86_400_000;
  console.log(`Permanent token expires ${EXPIRES.toISOString()} (${daysLeft.toFixed(1)} days)`);
  if (daysLeft <= 0) {
    console.error('Error: PERMANENT_TOKEN has expired — refresh it (see YMS Photo Gallery System note)');
    process.exit(EXIT_TOKEN);
  }
} else {
  console.log('Permanent token expiry could not be read (not a JWT?) — continuing');
}

const CLIENT = {
  bearerToken:  TOKEN,
  stelaBaseUrl: 'https://api.permanent.org/api/v2',
  baseUrl:      'https://app.permanent.org/api',
};

// ── Flickr oEmbed ─────────────────────────────────────────────────────────────

const AUTHOR_NAMES = { 'alh1': 'Allan Harris' };
function displayName(n) { return AUTHOR_NAMES[n] || n; }

// ── Permanent photographer config ─────────────────────────────────────────────

const PERMANENT_CONFIG_FILE = './permanent-config.json';
let permanentConfig = { defaultPhotographer: null, albums: {} };
if (existsSync(PERMANENT_CONFIG_FILE)) {
  permanentConfig = JSON.parse(readFileSync(PERMANENT_CONFIG_FILE, 'utf8'));
  console.log(`Loaded permanent config (default photographer: ${permanentConfig.defaultPhotographer || 'none'})`);
}

function getPhotographer(albumName) {
  return permanentConfig.albums[albumName] || permanentConfig.defaultPhotographer || null;
}

async function fetchOEmbed(photoUrl) {
  const url = `https://www.flickr.com/services/oembed/?url=${encodeURIComponent(photoUrl)}&format=json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`oEmbed ${res.status} for ${photoUrl}`);
  return res.json();
}

// ── Flickr gallery photos ─────────────────────────────────────────────────────
// Flickr won't list a gallery's photos without a (Pro-only) API key, so each
// config entry may carry `photoUrls`: the photo page URLs captured from the
// gallery page (bookmarklet / Gallery Manager). Each is resolved via oEmbed.
// Resolved photos are cached from the previous combined-gallery.json, keyed by
// photo page URL, so the nightly run only calls oEmbed for newly added photos.

const OEMBED_CONCURRENCY = 4;

// "https://www.flickr.com/photos/allan_harris/55708041626/in/gallery-…" →
// "https://www.flickr.com/photos/allan_harris/55708041626/"
function canonicalPhotoUrl(u) {
  const m = String(u || '').match(/flickr\.com\/photos\/([^/]+)\/(\d+)/);
  return m ? `https://www.flickr.com/photos/${m[1]}/${m[2]}/` : null;
}

function loadPhotoCache() {
  const cache = new Map();
  if (!existsSync(OUTPUT)) return cache;
  try {
    const prev = JSON.parse(readFileSync(OUTPUT, 'utf8'));
    for (const y of prev.years || [])
      for (const a of y.albums || [])
        if (a.type === 'flickr')
          for (const p of a.photos || [])
            if (p.flickrUrl && p.fullUrl) cache.set(p.flickrUrl, p);
  } catch (err) {
    console.warn(`Could not read previous ${OUTPUT} for photo cache: ${err.message}`);
  }
  return cache;
}

function photoFromOEmbed(pageUrl, o) {
  const full = o.url || null;
  // oEmbed gives the 1024px "_b" image; "_w" (400px) of the same photo suits grid tiles.
  const thumb = full && /_b\.jpg$/.test(full) ? full.replace(/_b\.jpg$/, '_w.jpg') : (o.thumbnail_url || full);
  return {
    id:         pageUrl.match(/\/(\d+)\/$/)[1],
    title:      o.title || '',
    date:       null,
    thumbUrl:   thumb,
    fullUrl:    full,
    flickrUrl:  pageUrl,
    credit:     displayName(o.author_name),
    license:    o.license || null,
    licenseUrl: o.license_url || null,
  };
}

async function resolveGalleryPhotos(photoUrls, cache) {
  const pages = [...new Set((photoUrls || []).map(canonicalPhotoUrl).filter(Boolean))];
  const out = new Array(pages.length).fill(null);
  let fetched = 0, failed = 0, next = 0;
  async function worker() {
    while (next < pages.length) {
      const i = next++;
      const page = pages[i];
      if (cache.has(page)) { out[i] = cache.get(page); continue; }
      try {
        out[i] = photoFromOEmbed(page, await fetchOEmbed(page));
        fetched++;
      } catch (err) {
        failed++;
        console.error(`      ✗ ${page}: ${err.message}`);
      }
    }
  }
  await Promise.all(Array.from({ length: OEMBED_CONCURRENCY }, worker));
  return { photos: out.filter(Boolean), fetched, failed, cached: pages.length - fetched - failed };
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function run() {

  // ── 1. Load Flickr config ───────────────────────────────────────────────────
  const flickrByYear = {}; // year → [gallery]
  if (existsSync(FLICKR_CONFIG)) {
    const config = JSON.parse(readFileSync(FLICKR_CONFIG, 'utf8'));
    const photoCache = loadPhotoCache();
    console.log(`Loading ${config.length} Flickr galleries (${photoCache.size} photos cached)…`);
    for (const entry of config) {
      const year = String(entry.year || 'Unknown');
      if (!flickrByYear[year]) flickrByYear[year] = [];
      let coverUrl = null, photographer = null;
      try {
        const oembed = await fetchOEmbed(entry.coverPhotoUrl);
        coverUrl     = oembed.url;
        photographer = displayName(oembed.author_name);
        console.log(`  ✓ "${entry.title}" (${year})`);
      } catch (err) {
        console.error(`  ✗ "${entry.title}": ${err.message}`);
      }

      // Photos for the in-site lightbox (optional — without them the widget
      // links out to Flickr as before)
      let photos = [];
      if (entry.photoUrls?.length) {
        const r = await resolveGalleryPhotos(entry.photoUrls, photoCache);
        photos = r.photos;
        console.log(`      ${photos.length} photos (${r.cached} cached, ${r.fetched} fetched${r.failed ? `, ${r.failed} failed` : ''})`);
      }

      flickrByYear[year].push({
        type:         'flickr',
        name:         entry.title,
        photographer: photographer || photos[0]?.credit || 'Allan Harris',
        coverUrl:     coverUrl || photos[0]?.thumbUrl || null,
        flickrUrl:    entry.flickrUrl,
        photos,
      });
    }
  } else {
    console.log('No flickr-galleries-config.json found, skipping Flickr galleries.');
  }

  // ── 2. Load Permanent.org structure ────────────────────────────────────────
  console.log(`\nLoading Permanent.org folder ${FOLDER_ID}…`);
  const root = await getFolder(CLIENT, { folderId: FOLDER_ID });
  const permanentByYear = {}; // year → [album]

  for (const yearFolder of root.folders) {
    const year = yearFolder.name;
    console.log(`  Year: ${year}`);
    permanentByYear[year] = [];

    const yearContents = await getFolder(CLIENT, { folderId: yearFolder.id });

    const records = yearContents.archiveRecords || [];
    const folders = yearContents.folders || [];

    // Photos directly in year folder (not in sub-albums)
    const directPhotos = records
      .filter(r => r.type === IMAGE_TYPE)
      .map(mapPhoto);

    if (directPhotos.length) {
      permanentByYear[year].push({
        type:         'permanent',
        name:         year,
        photographer: yearFolder.description || null,
        coverUrl:     directPhotos[0].thumbUrl,
        photos:       directPhotos,
      });
    }

    // Sub-album folders
    for (const albumFolder of folders) {
      const albumContents  = await getFolder(CLIENT, { folderId: albumFolder.id });
      const photos         = (albumContents.archiveRecords || [])
        .filter(r => r.type === IMAGE_TYPE)
        .map(mapPhoto);

      const coverUrl       = photos[0]?.thumbUrl || null;
      const isFirst        = !global._debuggedDesc;
      if (isFirst) global._debuggedDesc = true;
      const photographer   = getPhotographer(albumFolder.name);

      permanentByYear[year].push({
        type:         'permanent',
        name:         albumFolder.name,
        photographer,
        coverUrl,
        photos,
      });

      console.log(`    Album: "${albumFolder.name}" — ${photos.length} photos${photographer ? ` — ${photographer}` : ' — (no photographer)'}`);
    }
  }

  // ── 3. Merge by year ────────────────────────────────────────────────────────
  const allYears = new Set([
    ...Object.keys(permanentByYear),
    ...Object.keys(flickrByYear),
  ]);

  const years = Array.from(allYears)
    .sort((a, b) => b.localeCompare(a)) // descending
    .map(year => {
      const permanent = permanentByYear[year] || [];
      const flickr    = flickrByYear[year]    || [];

      // Year tile cover: first Flickr cover if available, else first Permanent cover
      const flickrCover    = flickr.find(g => g.coverUrl)?.coverUrl || null;
      const permanentCover = permanent.find(a => a.coverUrl)?.coverUrl || null;
      const coverUrl       = flickrCover || permanentCover;

      // Albums: permanent first, then flickr (within year, preserve order)
      const albums = [...permanent, ...flickr];

      return { year, coverUrl, albums };
    })
    .filter(y => y.albums.length > 0);

  // ── 4. Write output ─────────────────────────────────────────────────────────
  const output = {
    generatedAt:  new Date().toISOString(),
    totalYears:   years.length,
    totalAlbums:  years.reduce((n, y) => n + y.albums.length, 0),
    years,
  };

  writeFileSync(OUTPUT, JSON.stringify(output, null, 2));
  console.log(`\n✓ Wrote ${years.length} years, ${output.totalAlbums} albums to ${OUTPUT}`);
}

function mapPhoto(record) {
  const original  = record.files?.find(f => f.derivativeType === 'file.format.original');
  const converted = record.files?.find(f => f.derivativeType === 'file.format.converted');
  const fallback  = record.files?.[0];
  return {
    id:       record.id,
    title:    record.displayName || 'Untitled',
    date:     record.displayDate?.toISOString() ?? record.createdAt?.toISOString() ?? null,
    thumbUrl: (converted || original || fallback)?.fileUrl || null,
    fullUrl:  (original || fallback)?.fileUrl || null,
  };
}

run().catch(err => {
  const status = err?.statusCode;
  console.error(`Fatal error${status ? ` (HTTP ${status})` : ''}:`, err?.message || err);
  // The SDK throws HttpResponseError with .statusCode; 401/403 means the token was rejected.
  process.exit(status === 401 || status === 403 ? EXIT_TOKEN : 1);
});
