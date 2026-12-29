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
 * A gallery may mix photographers: its photos are sorted by date taken (oldest
 * first), each photo keeps its own credit, and the tile credits everyone.
 *
 * USAGE:
 *   PERMANENT_EMAIL="..." PERMANENT_PASSWORD="..." PERMANENT_FOLDER_ID=232580 node generate-combined-gallery.mjs
 *   (signs in afresh on every run — the normal way)
 * or, without the email and password:
 *   PERMANENT_TOKEN="eyJ..." PERMANENT_FOLDER_ID=232580 node generate-combined-gallery.mjs
 *   (uses a token copied by hand from the web app; it expires after about a month)
 */

import { getFolder } from '@permanentorg/sdk';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { logIn } from './permanent-login.mjs';

const EMAIL     = process.env.PERMANENT_EMAIL;
const PASSWORD  = process.env.PERMANENT_PASSWORD;
const FOLDER_ID = parseInt(process.env.PERMANENT_FOLDER_ID || '', 10);
const FLICKR_CONFIG = './flickr-galleries-config.json';
const OUTPUT    = './combined-gallery.json';
const IMAGE_TYPE = 'type.record.image';

// Exit codes: 0 = success, 2 = token expired/rejected, 3 = sign-in failed, 1 = any other failure.
// The workflow maps 2 → Homey tag=token_expired, 3 → tag=login_failed, anything else → tag=script_error.
const EXIT_TOKEN = 2;
const EXIT_LOGIN = 3;

if (!FOLDER_ID) { console.error('Error: PERMANENT_FOLDER_ID not set'); process.exit(1); }

// ── Get a token ───────────────────────────────────────────────────────────────
// With PERMANENT_EMAIL and PERMANENT_PASSWORD set, sign in for a fresh token on
// every run; PERMANENT_TOKEN is then ignored. Without them, fall back to the
// hand-copied PERMANENT_TOKEN.
let TOKEN;
if (EMAIL && PASSWORD) {
  try {
    TOKEN = await logIn(EMAIL, PASSWORD);
    console.log('Signed in to Permanent.org with PERMANENT_EMAIL — using a fresh token');
  } catch (err) {
    console.error(`Error: Permanent.org sign-in failed [${err.reason ?? 'unknown'}]: ${err.message}`);
    process.exit(EXIT_LOGIN);
  }
} else {
  TOKEN = process.env.PERMANENT_TOKEN;
  if (!TOKEN) { console.error('Error: set PERMANENT_EMAIL and PERMANENT_PASSWORD (or PERMANENT_TOKEN)'); process.exit(EXIT_TOKEN); }
  console.log('PERMANENT_EMAIL/PERMANENT_PASSWORD not set — using the hand-copied PERMANENT_TOKEN');
}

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

// Flickr account name (oEmbed author_name) → credit shown on the site. Names not
// listed are shown as Flickr gives them. Applied to cached photos too.
const AUTHOR_NAMES = { 'alh1': 'Allan Harris', 'peatfield': 'Lesley Peatfield' };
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
    author:     o.author_name || null,   // raw Flickr name, so credit can be re-mapped later
    credit:     displayName(o.author_name),
    license:    o.license || null,
    licenseUrl: o.license_url || null,
  };
}

// ── Flickr date taken ─────────────────────────────────────────────────────────
// oEmbed has no date, and the API needs a Pro key, so the date taken is read
// from the photo's own page: its embedded data holds
//   "_flickrModelRegistry":"photo-stats-models","dateTaken":"2025-11-08 22:09:26",…,"id":"54914924790"
// (camera time, no time zone). If that's missing, the visible "Taken on
// November 8, 2025" label gives the day only. Looked up once per photo and
// cached; a photo with no date found is retried after DATE_RETRY_DAYS.

const DATE_RETRY_DAYS    = 30;
const MAX_DATE_LOOKUPS   = 600;   // per run, to stay polite to Flickr
let dateLookups = 0;
const MONTHS = ['january','february','march','april','may','june','july',
                'august','september','october','november','december'];

function parseDateTaken(html, id) {
  const exact =
    html.match(new RegExp(`"photo-stats-models","dateTaken":"(\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d)"[^}]*?"id":"${id}"`)) ||
    html.match(/"dateTaken":"(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)"/);
  if (exact) return exact[1].replace(' ', 'T');
  const label = html.match(/Taken on\s+([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})/);
  if (label) {
    const m = MONTHS.indexOf(label[1].toLowerCase());
    if (m >= 0) return `${label[3]}-${String(m + 1).padStart(2, '0')}-${label[2].padStart(2, '0')}`;
  }
  return null;
}

async function fetchDateTaken(photo) {
  const res = await fetch(photo.flickrUrl, { headers: { 'Accept-Language': 'en-GB,en;q=0.9' } });
  if (!res.ok) throw new Error(`page ${res.status}`);
  return parseDateTaken(await res.text(), photo.id);
}

function needsDate(p) {
  if (p.date) return false;
  if (!p.dateCheckedAt) return true;
  return Date.now() - Date.parse(p.dateCheckedAt) > DATE_RETRY_DAYS * 86_400_000;
}

async function resolveGalleryPhotos(photoUrls, cache) {
  const pages = [...new Set((photoUrls || []).map(canonicalPhotoUrl).filter(Boolean))];
  const out = new Array(pages.length).fill(null);
  let fetched = 0, failed = 0, dated = 0, undated = 0, next = 0;
  async function worker() {
    while (next < pages.length) {
      const i = next++;
      const page = pages[i];
      let photo = null;
      if (cache.has(page)) {
        photo = { ...cache.get(page) };
        if (photo.author) photo.credit = displayName(photo.author);
      } else {
        try {
          photo = photoFromOEmbed(page, await fetchOEmbed(page));
          fetched++;
        } catch (err) {
          failed++;
          console.error(`      ✗ ${page}: ${err.message}`);
          continue;
        }
      }
      if (needsDate(photo) && dateLookups < MAX_DATE_LOOKUPS) {
        dateLookups++;
        try {
          photo.date = await fetchDateTaken(photo);
        } catch (err) {
          console.error(`      ✗ date for ${page}: ${err.message}`);
        }
        photo.dateCheckedAt = new Date().toISOString();
        if (photo.date) dated++; else undated++;
      }
      out[i] = photo;
    }
  }
  await Promise.all(Array.from({ length: OEMBED_CONCURRENCY }, worker));
  const photos = sortByDateTaken(out.filter(Boolean));
  return { photos, fetched, failed, dated, undated, cached: pages.length - fetched - failed };
}

// Oldest first, so photos from several photographers interleave in concert
// order. Photos with no date keep their gallery order, after the dated ones.
function sortByDateTaken(photos) {
  return photos
    .map((p, i) => ({ p, i }))
    .sort((a, b) => {
      if (a.p.date && b.p.date) return a.p.date < b.p.date ? -1 : a.p.date > b.p.date ? 1 : a.i - b.i;
      if (a.p.date) return -1;
      if (b.p.date) return 1;
      return a.i - b.i;
    })
    .map(x => x.p);
}

// "Allan Harris", "Allan Harris and Lesley Peatfield", "A, B and C" —
// photographers with the most photos in the gallery first.
function combinedCredit(photos) {
  const counts = new Map();
  for (const p of photos) if (p.credit) counts.set(p.credit, (counts.get(p.credit) || 0) + 1);
  const names = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n);
  if (names.length <= 1) return names[0] || null;
  return names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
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
        const withDate = photos.filter(p => p.date).length;
        console.log(`      ${photos.length} photos (${r.cached} cached, ${r.fetched} fetched${r.failed ? `, ${r.failed} failed` : ''}; ` +
                    `${withDate} dated${r.dated || r.undated ? `, ${r.dated} dates found and ${r.undated} not found this run` : ''})`);
      }

      flickrByYear[year].push({
        type:         'flickr',
        name:         entry.title,
        photographer: combinedCredit(photos) || photographer || 'Allan Harris',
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
