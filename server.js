'use strict';
/* Every Stream server: public site + JSON API + admin panel.
   Videos are stored on this server's disk (DATA_DIR/media). On Render, attach a Persistent Disk and set DATA_DIR to its mount path,
   otherwise files are deleted on every deploy/restart. Uploads arrive in small chunks (resumable), downloads support Range (seeking). */
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { Pool } = require('pg');
const fs = require('fs');
const fsp = fs.promises;

const env = process.env;
const PORT = env.PORT || 10000;
const need = ['DATABASE_URL', 'ADMIN_PASSWORD', 'SESSION_SECRET'];
const missing = need.filter(k => !env[k]);
if (missing.length) console.warn('WARNING missing environment variables: ' + missing.join(', '));

const DATA_DIR = env.DATA_DIR || path.join(__dirname, 'data');
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
fs.mkdirSync(MEDIA_DIR, { recursive: true });
fs.mkdirSync(TMP_DIR, { recursive: true });
const MAX_UPLOAD = (parseFloat(env.MAX_UPLOAD_GB) || 5) * 1024 ** 3;
const CHUNK = 8 * 1024 * 1024;
const pool = new Pool({ connectionString: env.DATABASE_URL, ssl: env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false } });

/* ---------- auth ---------- */
const hmac = v => crypto.createHmac('sha256', env.SESSION_SECRET || 'dev-secret').update(v).digest('hex');
const sha = v => crypto.createHash('sha256').update(String(v)).digest();
function makeToken() { const exp = Date.now() + 7 * 864e5; return exp + '.' + hmac(String(exp)); }
function validToken(t) {
  if (!t) return false;
  const [exp, sig] = t.split('.');
  if (!exp || !sig || +exp < Date.now()) return false;
  const a = Buffer.from(sig), b = Buffer.from(hmac(exp));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function getCookie(req, name) {
  const m = (req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : '';
}
const needAdmin = (req, res, next) => validToken(getCookie(req, 'zp_admin')) ? next() : res.status(401).json({ error: 'login required' });
const fails = new Map();
function tooMany(ip) { const f = fails.get(ip); return f && f.n >= 10 && Date.now() - f.t < 15 * 60e3; }
function noteFail(ip) { const f = fails.get(ip); if (!f || Date.now() - f.t > 15 * 60e3) fails.set(ip, { n: 1, t: Date.now() }); else f.n++; }

/* ---------- helpers ---------- */
const TYPES = ['movie', 'series', 'anime'];
const QUALITIES = ['SD', 'HD', 'FHD', '4K'];
const VIDEO_TYPES = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska', avi: 'video/x-msvideo', flv: 'video/x-flv', wmv: 'video/x-ms-wmv',
  mpg: 'video/mpeg', mpeg: 'video/mpeg', mpe: 'video/mpeg', mpv: 'video/mpeg', m2v: 'video/mpeg', '3gp': 'video/3gpp', '3g2': 'video/3gpp2', ts: 'video/mp2t', mts: 'video/mp2t', m2ts: 'video/mp2t', ogv: 'video/ogg', vob: 'video/mpeg' };
/* quality labels a language can have (one file per quality) */
const QLABELS = ['Original', '240p', '360p', '480p', '720p', '1080p', '1440p', '2K', '4K', '8K'];
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const list = (v, max = 10) => (Array.isArray(v) ? v : String(v || '').split(',')).map(x => str(x, 30)).filter(Boolean).slice(0, max);
const slug = s => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'title';
const hueOf = s => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h % 360; };
const runtimeOf = r => r.type === 'movie' ? (r.runtime || '') : 'S' + String(r.season || 1).padStart(2, '0') + ' · ' + r.episodes.length + ' eps';
const safeKey = k => typeof k === 'string' && /^media\/[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(k) && !k.includes('..');
const fileOf = k => path.basename(k);
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const mediaUrl = key => { const f = fileOf(key), exp = Date.now() + 6 * 3600e3; return '/media/' + encodeURIComponent(f) + '?exp=' + exp + '&sig=' + hmac('media:' + f + ':' + exp); };

function clean(b, existing) {
  const e = [];
  const title = str(b.title, 200); if (!title) e.push('Title is required');
  const type = TYPES.includes(b.type) ? b.type : null; if (!type) e.push('Type must be movie, series or anime');
  if (b.rights !== true) e.push('Rights confirmation is required');
  let eps = Array.isArray(b.episodes) ? b.episodes.slice(0, 300) : [];
  if (type === 'movie') eps = eps.slice(0, 1);
  if (!eps.length) e.push('Add at least one episode / video');
  const episodes = eps.map((x, i) => {
    const videos = {};
    for (const [lang, key] of Object.entries(x.videos || {})) {
      const l = str(lang, 30); if (!l) continue;
      if (safeKey(key)) videos[l] = key;
      else if (key && typeof key === 'object') {
        const m = {};
        for (const [q, k] of Object.entries(key)) if (QLABELS.includes(q) && safeKey(k)) m[q] = k;
        const qs = Object.keys(m); if (qs.length === 1 && qs[0] === 'Original') videos[l] = m.Original; else if (qs.length) videos[l] = m;
      }
    }
    if (!Object.keys(videos).length) e.push('Episode ' + (i + 1) + ' needs a video');
    const subs = {};
    for (const [lang, text] of Object.entries(x.subs || {})) {
      const l = str(lang, 30), t = String(text || '').replace(/^\uFEFF/, '');
      if (l && t.length < 400000 && /^WEBVTT/.test(t.trim())) subs[l] = t; else if (l) e.push('Subtitle "' + l + '" must be a .vtt (WebVTT) file');
    }
    return { t: str(x.t, 200) || (type === 'movie' ? title : 'Episode ' + (i + 1)), len: str(x.len, 20), videos, subs };
  });
  let poster;
  if (b.poster === undefined) poster = undefined;
  else if (b.poster === '' || b.poster === null) poster = null;
  else if (typeof b.poster === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.poster) && b.poster.length < 900000) poster = b.poster;
  else e.push('Poster must be a small jpg/png/webp image');
  let backdrop;
  if (b.backdrop === undefined) backdrop = undefined;
  else if (b.backdrop === '' || b.backdrop === null) backdrop = null;
  else if (typeof b.backdrop === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.backdrop) && b.backdrop.length < 1800000) backdrop = b.backdrop;
  else e.push('Backdrop must be a jpg/png/webp image under about 1.3 MB');
  let trailer;
  if (b.trailer === undefined) trailer = undefined;
  else if (b.trailer === '' || b.trailer === null) trailer = null;
  else if (typeof b.trailer === 'string') {
    const t = b.trailer.trim(), m = /(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:[^#]*&)?v=|embed\/|shorts\/|live\/))([A-Za-z0-9_-]{11})/.exec(t);
    if (safeKey(t)) trailer = t;
    else if (m) trailer = 'yt:' + m[1];
    else if (/^yt:[A-Za-z0-9_-]{11}$/.test(t)) trailer = t;
    else if (/^[A-Za-z0-9_-]{11}$/.test(t)) trailer = 'yt:' + t;
    else e.push('Trailer must be a YouTube link or an uploaded video');
  } else e.push('Trailer must be a YouTube link or an uploaded video');
  const year = parseInt(b.year, 10);
  const row = {
    title, type, year: year >= 1900 && year <= 2100 ? year : new Date().getFullYear(),
    lang: list(b.lang), genre: list(b.genre),
    quality: QUALITIES.includes(b.quality) ? b.quality : 'HD', rating: str(b.rating, 12) || 'UA 13+',
    runtime: str(b.runtime, 30), season: Math.min(50, Math.max(1, parseInt(b.season, 10) || 1)),
    description: str(b.description, 2000), poster, backdrop, trailer, episodes
  };
  if (!row.lang.length) row.lang = [...new Set(episodes.flatMap(x => Object.keys(x.videos)))];
  return { row, errors: e };
}

const publicItem = r => {
  const it = {
    id: r.id, title: r.title, type: r.type, year: r.year, lang: r.lang, genre: r.genre, quality: r.quality, rating: r.rating,
    runtime: runtimeOf({ type: r.type, runtime: r.runtime, season: r.season, episodes: r.episodes }),
    hue: [hueOf(r.title), (hueOf(r.title) + 60) % 360], desc: r.description, views: r.views | 0, avg: r.avg == null ? null : Number(r.avg), rc: r.rc | 0,
    poster: r.has_poster ? '/poster/' + encodeURIComponent(r.id) + '?v=' + Math.floor(new Date(r.updated_at).getTime() / 1000) : null,
    backdrop: r.has_backdrop ? '/backdrop/' + encodeURIComponent(r.id) + '?v=' + Math.floor(new Date(r.updated_at).getTime() / 1000) : null
  };
  if (r.trailer) it.trailer = r.trailer.startsWith('yt:') ? { k: 'yt', id: r.trailer.slice(3) } : (safeKey(r.trailer) ? { k: 'file', url: mediaUrl(r.trailer) } : null);
  if (r.type !== 'movie') it.episodes = r.episodes.map(x => ({ t: x.t, len: x.len }));
  if ((r.episodes || []).some(x => Object.values(x.videos || {}).some(v => v && typeof v === 'object' && v['4K']))) it.quality = '4K';
  return it;
};
const COLS = 'id,title,type,year,lang,genre,quality,rating,runtime,season,description,episodes,views,updated_at,(poster IS NOT NULL) AS has_poster,(backdrop IS NOT NULL) AS has_backdrop,trailer';
const deleteKeys = async keys => { for (const k of keys) { try { await fsp.unlink(path.join(MEDIA_DIR, fileOf(k))); } catch (e) { if (e.code !== 'ENOENT') console.warn('delete failed', k, e.message); } } };
const keysOf = eps => (eps || []).flatMap(x => Object.values(x.videos || {}).flatMap(v => typeof v === 'string' ? [v] : Object.values(v || {})));

/* ---------- app ---------- */
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => { res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' }); next(); });
app.use(express.json({ limit: '4mb' }));

/* public API */
app.get('/api/titles', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT ' + COLS + ', (SELECT ROUND(AVG(stars)::numeric,1) FROM ratings WHERE title_id=catalog_titles.id) AS avg, (SELECT COUNT(*)::int FROM ratings WHERE title_id=catalog_titles.id) AS rc FROM catalog_titles ORDER BY year DESC, created_at DESC');
    res.set('Cache-Control', 'no-store').json(rows.map(publicItem));
  } catch (e) { console.error(e); res.status(500).json({ error: 'server' }); }
});
app.get('/poster/:id', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT poster FROM catalog_titles WHERE id=$1', [req.params.id]);
    const m = rows[0] && rows[0].poster && rows[0].poster.match(/^data:(image\/[a-z]+);base64,(.+)$/);
    if (!m) return res.sendStatus(404);
    res.set({ 'Content-Type': m[1], 'Cache-Control': 'public, max-age=86400' }).send(Buffer.from(m[2], 'base64'));
  } catch (e) { res.sendStatus(500); }
});
app.get('/backdrop/:id', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT backdrop FROM catalog_titles WHERE id=$1', [req.params.id]);
    const m = rows[0] && rows[0].backdrop && rows[0].backdrop.match(/^data:(image\/[a-z]+);base64,(.+)$/);
    if (!m) return res.sendStatus(404);
    res.set({ 'Content-Type': m[1], 'Cache-Control': 'public, max-age=86400' }).send(Buffer.from(m[2], 'base64'));
  } catch (e) { res.sendStatus(500); }
});
app.get('/api/play/:id/:ep', async (req, res) => {
  try {
    const ep = parseInt(req.params.ep, 10);
    const { rows } = await pool.query('SELECT episodes FROM catalog_titles WHERE id=$1', [req.params.id]);
    const E = rows[0] && rows[0].episodes[ep - 1];
    if (!E) return res.status(404).json({ error: 'not found' });
    pool.query('UPDATE catalog_titles SET views=views+1 WHERE id=$1', [req.params.id]).catch(() => {});
    const audio = {};
    for (const [lang, key] of Object.entries(E.videos)) {
      if (typeof key === 'string') audio[lang] = mediaUrl(key);
      else { audio[lang] = {}; for (const [q, k] of Object.entries(key || {})) audio[lang][q] = mediaUrl(k); }
    }
    const subs = {};
    for (const lang of Object.keys(E.subs || {})) subs[lang] = '/sub/' + encodeURIComponent(req.params.id) + '/' + ep + '/' + encodeURIComponent(lang) + '.vtt';
    res.set('Cache-Control', 'no-store').json({ audio, subs });
  } catch (e) { console.error(e); res.status(500).json({ error: 'server' }); }
});
app.get('/media/:file', (req, res) => {
  const f = req.params.file, exp = Number(req.query.exp);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(f) || f.includes('..')) return res.sendStatus(404);
  if (!(exp > Date.now()) || !safeEq(req.query.sig || '', hmac('media:' + f + ':' + exp))) return res.sendStatus(403);
  res.sendFile(f, { root: MEDIA_DIR, acceptRanges: true, headers: { 'Cache-Control': 'private, max-age=3600' } }, err => {
    if (err && !res.headersSent) res.sendStatus(err.code === 'ENOENT' ? 404 : 500);
  });
});
app.get('/sub/:id/:ep/:file', async (req, res) => {
  try {
    const lang = req.params.file.replace(/\.vtt$/, '');
    const { rows } = await pool.query('SELECT episodes FROM catalog_titles WHERE id=$1', [req.params.id]);
    const t = rows[0] && rows[0].episodes[parseInt(req.params.ep, 10) - 1] && rows[0].episodes[parseInt(req.params.ep, 10) - 1].subs[lang];
    if (!t) return res.sendStatus(404);
    res.set({ 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }).send(t);
  } catch (e) { res.sendStatus(500); }
});

/* ---------- audience accounts ---------- */
const hashPw = (pw, salt = crypto.randomBytes(16).toString('hex')) => salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
const checkPw = (pw, stored) => { const [salt, h] = String(stored).split(':'); return !!(salt && h) && safeEq(crypto.scryptSync(pw, salt, 64).toString('hex'), h); };
const userToken = id => { const exp = Date.now() + 30 * 864e5; return id + '.' + exp + '.' + hmac('u:' + id + '.' + exp); };
async function getUser(req) {
  const t = getCookie(req, 'zp_user').split('.');
  if (t.length !== 3 || !/^\d+$/.test(t[0]) || !(+t[1] > Date.now()) || !safeEq(t[2], hmac('u:' + t[0] + '.' + t[1]))) return null;
  const { rows } = await pool.query('SELECT id,email FROM users WHERE id=$1', [parseInt(t[0], 10)]);
  return rows[0] || null;
}
const setUserCookie = (req, res, id) => res.cookie('zp_user', userToken(id), { httpOnly: true, sameSite: 'strict', secure: req.secure, maxAge: 30 * 864e5, path: '/' });
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const signups = new Map();
app.post('/api/signup', async (req, res) => {
  try {
    const email = str(req.body.email, 200).toLowerCase(), pw = String(req.body.password || '');
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email' });
    if (pw.length < 8 || pw.length > 100) return res.status(400).json({ error: 'Password must be 8 to 100 characters' });
    const sg = signups.get(req.ip) || { n: 0, t: Date.now() };
    if (Date.now() - sg.t > 36e5) { sg.n = 0; sg.t = Date.now(); }
    if (++sg.n > 10) return res.status(429).json({ error: 'Too many signups. Try later.' });
    signups.set(req.ip, sg);
    const { rows } = await pool.query('INSERT INTO users(email,pass) VALUES($1,$2) ON CONFLICT (email) DO NOTHING RETURNING id,email', [email, hashPw(pw)]);
    if (!rows[0]) return res.status(409).json({ error: 'This email already has an account. Please login.' });
    setUserCookie(req, res, rows[0].id);
    res.json({ user: { email: rows[0].email } });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Signup failed' }); }
});
app.post('/api/login', async (req, res) => {
  try {
    const key = 'u:' + req.ip;
    if (tooMany(key)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
    const email = str(req.body.email, 200).toLowerCase();
    const { rows } = await pool.query('SELECT id,email,pass FROM users WHERE email=$1', [email]);
    if (!rows[0] || !checkPw(String(req.body.password || ''), rows[0].pass)) { noteFail(key); return res.status(401).json({ error: 'Wrong email or password' }); }
    fails.delete(key);
    setUserCookie(req, res, rows[0].id);
    res.json({ user: { email: rows[0].email } });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Login failed' }); }
});
app.post('/api/logout', (req, res) => { res.clearCookie('zp_user', { path: '/' }); res.json({ ok: true }); });
app.get('/api/me', async (req, res) => { try { const u = await getUser(req); res.set('Cache-Control', 'no-store').json({ user: u ? { email: u.email } : null }); } catch (e) { res.json({ user: null }); } });

/* ratings (1-5 stars, one per member per title) */
app.get('/api/myrating/:id', async (req, res) => {
  try { const u = await getUser(req); if (!u) return res.json({ stars: 0 });
    const { rows } = await pool.query('SELECT stars FROM ratings WHERE user_id=$1 AND title_id=$2', [u.id, req.params.id]);
    res.set('Cache-Control', 'no-store').json({ stars: rows[0] ? rows[0].stars : 0 });
  } catch (e) { res.json({ stars: 0 }); }
});
app.post('/api/rate', async (req, res) => {
  try {
    const u = await getUser(req); if (!u) return res.status(401).json({ error: 'Please log in to rate.' });
    const id = String((req.body && req.body.id) || ''), stars = parseInt(req.body && req.body.stars, 10);
    if (!(stars >= 1 && stars <= 5)) return res.status(400).json({ error: 'Pick 1 to 5 stars.' });
    const t = await pool.query('SELECT 1 FROM catalog_titles WHERE id=$1', [id]); if (!t.rows[0]) return res.status(404).json({ error: 'Not found' });
    await pool.query('INSERT INTO ratings(user_id,title_id,stars) VALUES($1,$2,$3) ON CONFLICT (user_id,title_id) DO UPDATE SET stars=$3, updated_at=now()', [u.id, id, stars]);
    const a = await pool.query('SELECT ROUND(AVG(stars)::numeric,1) AS avg, COUNT(*)::int AS rc FROM ratings WHERE title_id=$1', [id]);
    res.json({ stars, avg: Number(a.rows[0].avg), rc: a.rows[0].rc });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Could not save rating' }); }
});

app.get('/api/settings', async (req, res) => { try { res.set('Cache-Control', 'no-store').json({ contact: await readSettings() }); } catch (e) { res.json({ contact: {} }); } });
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

/* admin */
/* pages: work from ./public, or from the repo root if the files were uploaded flat */
const PUBLIC = fs.existsSync(path.join(__dirname, 'public', 'index.html')) ? path.join(__dirname, 'public') : __dirname;
app.get(['/', '/index.html'], (req, res) => res.sendFile(path.join(PUBLIC, 'index.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(PUBLIC, 'admin.html')));
app.get('/diag', (req, res) => res.set('Cache-Control', 'no-store').sendFile(path.join(PUBLIC, 'diag.html'), err => { if (err && !res.headersSent) res.sendStatus(404); }));
/* PWA files (installable app) */
const PWA = { '/manifest.webmanifest': 'application/manifest+json', '/sw.js': 'application/javascript', '/icon-192.png': 'image/png', '/icon-512.png': 'image/png', '/icon-maskable-512.png': 'image/png', '/apple-touch-icon.png': 'image/png' };
for (const [url, type] of Object.entries(PWA)) {
  app.get(url, (req, res) => res.type(type).set('Cache-Control', 'no-cache')
    .sendFile(path.join(PUBLIC, url.slice(1)), err => { if (err && !res.headersSent) res.sendStatus(404); }));
}
app.post('/admin/login', (req, res) => {
  if (tooMany(req.ip)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  const ok = env.ADMIN_PASSWORD && crypto.timingSafeEqual(sha(req.body && req.body.password), sha(env.ADMIN_PASSWORD));
  if (!ok) { noteFail(req.ip); return res.status(401).json({ error: 'Wrong password' }); }
  fails.delete(req.ip);
  res.cookie('zp_admin', makeToken(), { httpOnly: true, sameSite: 'strict', secure: req.secure, maxAge: 7 * 864e5, path: '/' });
  res.json({ ok: true });
});
app.post('/admin/logout', (req, res) => { res.clearCookie('zp_admin', { path: '/' }); res.json({ ok: true }); });
app.get('/admin/api/me', (req, res) => res.json({ admin: validToken(getCookie(req, 'zp_admin')) }));

app.get('/admin/api/titles', needAdmin, async (req, res) => {
  const { rows } = await pool.query('SELECT ' + COLS + ' FROM catalog_titles ORDER BY created_at DESC');
  res.json(rows.map(r => ({ ...r, poster_url: r.has_poster ? '/poster/' + encodeURIComponent(r.id) + '?v=' + Math.floor(new Date(r.updated_at).getTime() / 1000) : null, backdrop_url: r.has_backdrop ? '/backdrop/' + encodeURIComponent(r.id) + '?v=' + Math.floor(new Date(r.updated_at).getTime() / 1000) : null })));
});
const extOf = name => (String(name || '').split('.').pop() || '').toLowerCase();
const validId = id => /^[a-f0-9]{16}$/.test(id);
app.post('/admin/api/upload/init', needAdmin, async (req, res) => {
  try {
    const ext = extOf(req.body.filename);
    if (!VIDEO_TYPES[ext]) return res.status(400).json({ error: 'Allowed video types: ' + Object.keys(VIDEO_TYPES).join(', ') });
    if (Number(req.body.size) > MAX_UPLOAD) return res.status(400).json({ error: 'File too large (max ' + (MAX_UPLOAD / 1024 ** 3) + ' GB)' });
    const id = crypto.randomBytes(8).toString('hex');
    await fsp.writeFile(path.join(TMP_DIR, id), '');
    res.json({ id, chunk: CHUNK });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Could not start upload' }); }
});
app.get('/admin/api/upload/:id', needAdmin, async (req, res) => {
  if (!validId(req.params.id)) return res.sendStatus(404);
  try { res.json({ size: (await fsp.stat(path.join(TMP_DIR, req.params.id))).size }); } catch (e) { res.sendStatus(404); }
});
app.put('/admin/api/upload/:id', needAdmin, async (req, res) => {
  if (!validId(req.params.id)) return res.sendStatus(404);
  const file = path.join(TMP_DIR, req.params.id);
  let st; try { st = await fsp.stat(file); } catch (e) { return res.sendStatus(404); }
  if (Number(req.query.offset) !== st.size) return res.status(409).json({ size: st.size });
  let got = 0, done = false;
  const out = fs.createWriteStream(file, { flags: 'a' });
  const fail = (code, msg) => { if (done) return; done = true; out.destroy(); if (!res.headersSent) res.status(code).json({ error: msg }); };
  req.on('data', c => { got += c.length; if (got > CHUNK * 2 || st.size + got > MAX_UPLOAD) { fail(413, 'Chunk too large'); req.destroy(); } });
  req.on('aborted', () => { done = true; out.end(); });
  out.on('error', () => fail(500, 'Disk write failed (disk full?)'));
  out.on('finish', () => { if (!done) { done = true; res.json({ size: st.size + got }); } });
  req.pipe(out);
});
app.post('/admin/api/upload/:id/finish', needAdmin, async (req, res) => {
  try {
    if (!validId(req.params.id)) return res.sendStatus(404);
    const ext = extOf(req.body.filename);
    if (!VIDEO_TYPES[ext]) return res.status(400).json({ error: 'Bad file type' });
    const file = path.join(TMP_DIR, req.params.id);
    const st = await fsp.stat(file);
    if (!st.size || (req.body.size && Number(req.body.size) !== st.size)) return res.status(400).json({ error: 'Upload incomplete, please try again' });
    const base = str(req.body.filename, 200).replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'video';
    const key = 'media/' + crypto.randomBytes(6).toString('hex') + '-' + base + '.' + ext;
    await fsp.rename(file, path.join(MEDIA_DIR, fileOf(key)));
    res.json({ key });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Could not finish upload' }); }
});
async function saveTitle(id, body, creating) {
  const { rows } = await pool.query('SELECT episodes,trailer FROM catalog_titles WHERE id=$1', [id]);
  const old = rows[0];
  const { row, errors } = clean(body, old);
  if (errors.length) return { errors };
  const vals = [row.title, row.type, row.year, row.lang, row.genre, row.quality, row.rating, row.runtime, row.season,
    hueOf(row.title), (hueOf(row.title) + 60) % 360, row.description, JSON.stringify(row.episodes)];
  if (creating) {
    await pool.query(`INSERT INTO catalog_titles(id,title,type,year,lang,genre,quality,rating,runtime,season,hue1,hue2,description,episodes,poster,rights_note,backdrop,trailer)
      VALUES($14,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$15,'confirmed by admin',$16,$17)`, [...vals, id, row.poster || null, row.backdrop || null, row.trailer || null]);
  } else {
    await pool.query(`UPDATE catalog_titles SET title=$1,type=$2,year=$3,lang=$4,genre=$5,quality=$6,rating=$7,runtime=$8,season=$9,hue1=$10,hue2=$11,description=$12,episodes=$13::jsonb,
      poster=CASE WHEN $15::boolean THEN $16 ELSE poster END, backdrop=CASE WHEN $17::boolean THEN $18 ELSE backdrop END, trailer=CASE WHEN $19::boolean THEN $20 ELSE trailer END, updated_at=now() WHERE id=$14`, [...vals, id, row.poster !== undefined, row.poster || null, row.backdrop !== undefined, row.backdrop || null, row.trailer !== undefined, row.trailer || null]);
    const tkey = t => safeKey(t) ? [t] : [];
    const keep = new Set([...keysOf(row.episodes), ...(row.trailer === undefined ? tkey(old.trailer) : tkey(row.trailer))]);
    deleteKeys([...keysOf(old.episodes), ...tkey(old.trailer)].filter(k => !keep.has(k)));
  }
  return { id };
}
app.post('/admin/api/titles', needAdmin, async (req, res) => {
  try {
    let id = slug(str(req.body.title, 200)) + (parseInt(req.body.year, 10) ? '-' + parseInt(req.body.year, 10) : '');
    const base = id; let n = 2;
    while ((await pool.query('SELECT 1 FROM catalog_titles WHERE id=$1', [id])).rowCount) id = base + '-' + n++;
    const r = await saveTitle(id, req.body, true);
    r.errors ? res.status(400).json({ error: r.errors.join('. ') }) : res.json(r);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Save failed' }); }
});
app.put('/admin/api/titles/:id', needAdmin, async (req, res) => {
  try {
    if (!(await pool.query('SELECT 1 FROM catalog_titles WHERE id=$1', [req.params.id])).rowCount) return res.sendStatus(404);
    const r = await saveTitle(req.params.id, req.body, false);
    r.errors ? res.status(400).json({ error: r.errors.join('. ') }) : res.json(r);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Save failed' }); }
});
app.delete('/admin/api/titles/:id', needAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query('DELETE FROM catalog_titles WHERE id=$1 RETURNING episodes,trailer', [req.params.id]);
    pool.query('DELETE FROM ratings WHERE title_id=$1', [req.params.id]).catch(() => {});
    if (rows[0]) deleteKeys([...keysOf(rows[0].episodes), ...(safeKey(rows[0].trailer) ? [rows[0].trailer] : [])]);
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Delete failed' }); }
});


/* ---- admin: users ---- */
/* site settings (contact details shown on the Contact page) */
const SET_KEYS = ['email', 'whatsapp', 'telegram', 'instagram', 'note'];
const readSettings = async () => { const o = {}; const { rows } = await pool.query("SELECT k,v FROM site_settings WHERE k LIKE 'contact.%'"); rows.forEach(r => { o[r.k.slice(8)] = r.v; }); return o; };
app.get('/admin/api/settings', needAdmin, async (req, res) => { try { res.json({ contact: await readSettings() }); } catch (e) { res.status(500).json({ error: 'Failed' }); } });
app.put('/admin/api/settings', needAdmin, async (req, res) => {
  try {
    const c = (req.body && req.body.contact) || {};
    for (const k of SET_KEYS) {
      const v = str(c[k], k === 'note' ? 400 : 120).replace(/[<>]/g, '');
      await pool.query("INSERT INTO site_settings(k,v) VALUES($1,$2) ON CONFLICT (k) DO UPDATE SET v=$2", ['contact.' + k, v]);
    }
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Could not save' }); }
});
app.get('/admin/api/users', needAdmin, async (req, res) => {
  try {
    const t = await pool.query("SELECT count(*)::int AS total, count(*) FILTER (WHERE created_at > now() - interval '1 day')::int AS today, count(*) FILTER (WHERE created_at > now() - interval '7 days')::int AS week FROM users");
    const r = await pool.query('SELECT id,email,created_at FROM users ORDER BY id DESC LIMIT 200');
    res.json({ ...t.rows[0], users: r.rows });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Failed' }); }
});
app.delete('/admin/api/users/:id', needAdmin, async (req, res) => {
  try { await pool.query('DELETE FROM users WHERE id=$1', [parseInt(req.params.id, 10) || 0]); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: 'Failed' }); }
});

(async () => {
  await pool.query(`CREATE TABLE IF NOT EXISTS catalog_titles(
    id TEXT PRIMARY KEY, title TEXT NOT NULL, type TEXT NOT NULL, year INT, lang TEXT[] DEFAULT '{}', genre TEXT[] DEFAULT '{}',
    quality TEXT, rating TEXT, runtime TEXT, season INT DEFAULT 1, hue1 INT, hue2 INT, description TEXT, poster TEXT, rights_note TEXT,
    episodes JSONB NOT NULL DEFAULT '[]', created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now())`);
  await pool.query('ALTER TABLE catalog_titles ADD COLUMN IF NOT EXISTS views INT NOT NULL DEFAULT 0');
  await pool.query('ALTER TABLE catalog_titles ADD COLUMN IF NOT EXISTS backdrop TEXT');
  await pool.query('ALTER TABLE catalog_titles ADD COLUMN IF NOT EXISTS trailer TEXT');
  await pool.query(`CREATE TABLE IF NOT EXISTS users(id SERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS ratings(user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, title_id TEXT NOT NULL, stars INT NOT NULL CHECK (stars BETWEEN 1 AND 5), updated_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY(user_id,title_id))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS site_settings(k TEXT PRIMARY KEY, v TEXT NOT NULL DEFAULT '')`);
  const sweep = async () => { try { for (const f of await fsp.readdir(TMP_DIR)) { const p = path.join(TMP_DIR, f); if (Date.now() - (await fsp.stat(p)).mtimeMs > 864e5) await fsp.unlink(p); } } catch (e) {} };
  sweep(); setInterval(sweep, 6 * 3600e3).unref();
  app.listen(PORT, () => console.log('Every Stream listening on ' + PORT + '; database initialized.'));
})().catch(e => { console.error('Startup failed:', e); process.exit(1); });
