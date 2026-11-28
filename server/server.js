/*
 * LOTTO INSIGHT 서버
 *  - public/ 폴더의 웹앱 제공
 *  - 로또 데이터 중계·캐시·검증 (/api/all, /api/latest, /api/stores/:회차)
 *  - 웹 푸시 구독 저장 (/api/push/*)
 *  - 토요일 추첨 후 당첨번호 확인 → 저장번호 비교 → 푸시 발송 (내부 스케줄러 + 외부 크론 호출 겸용)
 *
 * 실행: npm install → .env 작성 → npm start
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const webpush = require('web-push');
const Engine = require('../public/js/engine.js');

// ---------- 설정 (.env 파일 또는 환경변수) ----------
loadEnv(path.join(__dirname, '..', '.env'));
const PORT = Number(process.env.PORT || 8080);
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:admin@example.com';
const CRON_SECRET = process.env.CRON_SECRET || '';
const DATA_BASE = (process.env.DATA_BASE || 'https://smok95.github.io/lotto').replace(/\/$/, '');
const SITE_URL = process.env.SITE_URL || '/';

const ROOT = path.join(__dirname, '..', 'public');
const DATA_DIR = path.join(__dirname, 'data');
const LOG_DIR = path.join(__dirname, 'logs');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(LOG_DIR, { recursive: true });
const SUBS_FILE = path.join(DATA_DIR, 'subscriptions.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const CACHE_FILE = path.join(DATA_DIR, 'all-cache.json');

const pushReady = !!(VAPID_PUBLIC && VAPID_PRIVATE);
if (pushReady) webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);

function loadEnv(file) {
  try {
    fs.readFileSync(file, 'utf8').split(/\r?\n/).forEach((line) => {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    });
  } catch (e) { /* .env 없음 */ }
}

// ---------- 로그 ----------
function log(level, msg, extra) {
  const line = `${new Date().toISOString()} [${level}] ${msg}${extra ? ' ' + JSON.stringify(extra) : ''}`;
  console.log(line);
  fs.appendFile(path.join(LOG_DIR, 'app.log'), line + '\n', () => {});
}

// ---------- 파일 저장 (원자적 쓰기) ----------
function readJSON(file, def) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return def; } }
function writeJSON(file, obj) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// ---------- 외부 데이터 (재시도 + 캐시 + 검증) ----------
async function fetchJSON(url, tries = 3) {
  let err;
  for (let i = 0; i < tries; i++) {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 10000);
      const res = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': 'LottoInsight/1.0' } });
      clearTimeout(t);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } catch (e) {
      err = e;
      await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, i))); // 1s, 2s, 4s
    }
  }
  throw err;
}
const cache = { all: readJSON(CACHE_FILE, null), allAt: 0, latest: null, latestAt: 0, stores: new Map() };

async function getAll(force) {
  if (!force && cache.all && Date.now() - cache.allAt < 30 * 60e3) return cache.all;
  try {
    const data = await fetchJSON(DATA_BASE + '/results/all.json');
    const v = Engine.validateDraws(data);
    if (!v.draws.length) throw new Error('empty dataset');
    if (v.missing.length || v.issues.length) log('WARN', '데이터 검사 경고', { missing: v.missing.slice(0, 20), issues: v.issues.slice(0, 20) });
    // 이전보다 회차가 줄어든 데이터는 거부 (제공처 오류 방지)
    const prevMax = cache.all ? Math.max(...cache.all.map((d) => d.draw_no)) : 0;
    if (v.draws[v.draws.length - 1].no < prevMax) throw new Error('dataset regressed');
    cache.all = data; cache.allAt = Date.now();
    writeJSON(CACHE_FILE, data);
  } catch (e) {
    log('ERROR', '전체 데이터 갱신 실패 — 캐시 사용', { error: String(e.message || e) });
    if (!cache.all) throw e;
  }
  return cache.all;
}
async function getLatest(force) {
  if (!force && cache.latest && Date.now() - cache.latestAt < 60e3) return cache.latest;
  const data = await fetchJSON(DATA_BASE + '/results/latest.json');
  const v = Engine.validateDraws([data]);
  if (!v.draws.length) throw new Error('invalid latest');
  cache.latest = data; cache.latestAt = Date.now();
  if (cache.all && !cache.all.some((d) => d.draw_no === data.draw_no)) {
    const max = Math.max(...cache.all.map((d) => d.draw_no));
    if (data.draw_no === max + 1) { cache.all.push(data); writeJSON(CACHE_FILE, cache.all); }
    else getAll(true).catch(() => {});
  }
  return data;
}
async function getStores(n) {
  const c = cache.stores.get(n);
  if (c && (c.list.length || Date.now() - c.at < 10 * 60e3)) return c.list;
  const list = await fetchJSON(`${DATA_BASE}/winning-stores/${n}.json`);
  const clean = Array.isArray(list) ? list.filter((s) => s && typeof s.name === 'string').map((s) => ({
    name: s.name.slice(0, 80), address: String(s.address || '').slice(0, 160), combination: String(s.combination || '').slice(0, 10)
  })) : [];
  cache.stores.set(n, { list: clean, at: Date.now() });
  return clean;
}

// ---------- 푸시 구독 ----------
const subId = (endpoint) => crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 32);
function cleanSaved(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.slice(0, 500).filter((s) => s && Number.isInteger(s.round) && Array.isArray(s.nums) && s.nums.length === 6 &&
    new Set(s.nums).size === 6 && s.nums.every((n) => Number.isInteger(n) && n >= 1 && n <= 45))
    .map((s) => ({ round: s.round, nums: s.nums.slice().sort((a, b) => a - b), savedAt: Number(s.savedAt) || Date.now() }));
}
function validSubscription(s) {
  return s && typeof s.endpoint === 'string' && /^https:\/\//.test(s.endpoint) && s.endpoint.length < 1000 &&
    s.keys && typeof s.keys.p256dh === 'string' && typeof s.keys.auth === 'string';
}

// ---------- 당첨 확인 & 발송 ----------
const RANK_TEXT = {
  1: '축하드립니다! 이번 주 1등 당첨번호 6개가 모두 일치했습니다!',
  2: '축하드립니다! 2등에 당첨되었습니다 (5개 + 보너스 일치)',
  3: '축하드립니다! 3등에 당첨되었습니다 (5개 일치)',
  4: '축하드립니다! 4등에 당첨되었습니다 (4개 일치)',
  5: '축하드립니다! 5등에 당첨되었습니다 (3개 일치)',
  0: '이번 주는 아쉽게 당첨되지 않았습니다. 다음 주를 기대해 보세요!'
};
function salesClose(dateStr) { const [y, m, d] = dateStr.slice(0, 10).split('-').map(Number); return Date.UTC(y, m - 1, d, 11, 0); } // 20:00 KST
let running = false;
async function runCheck(reason) {
  if (running) return { skipped: 'running' };
  running = true;
  try {
    const latest = await getLatest(true);
    const draw = Engine.validateDraws([latest]).draws[0];
    const state = readJSON(STATE_FILE, { lastChecked: 0 });
    if (draw.no <= state.lastChecked) return { round: draw.no, status: 'already-checked' };
    // 날짜 검증: 발표 회차의 추첨일이 미래이면 비정상 데이터
    if (salesClose(draw.date) > Date.now()) { log('WARN', '추첨 전 데이터 감지 — 무시', { round: draw.no }); return { status: 'future-data' }; }
    const subs = readJSON(SUBS_FILE, {});
    let sent = 0, removed = 0, failed = 0;
    const close = salesClose(draw.date);
    for (const [id, rec] of Object.entries(subs)) {
      rec.notified = rec.notified || {};
      if (rec.notified[draw.no]) continue; // 같은 회차 중복 발송 방지
      const mine = (rec.saved || []).filter((s) => s.round === draw.no && s.savedAt < close);
      if (!mine.length) continue;
      const ranks = mine.map((s) => Engine.rankOf(s.nums, draw.nums, draw.bonus).rank);
      const wins = ranks.filter((r) => r);
      const best = wins.length ? Math.min(...wins) : 0;
      const payload = JSON.stringify({
        title: best ? `제${draw.no}회 ${best}등 당첨!` : `제${draw.no}회 당첨 결과`,
        body: RANK_TEXT[best] + (wins.length > 1 ? ` (당첨 ${wins.length}게임)` : ''),
        round: draw.no, rank: best, url: SITE_URL.replace(/\/?$/, '/') + '#check'
      });
      let ok = false;
      for (let i = 0; i < 3 && !ok; i++) {
        try { await webpush.sendNotification(rec.subscription, payload, { TTL: 60 * 60 * 24 }); ok = true; }
        catch (e) {
          if (e.statusCode === 404 || e.statusCode === 410) { delete subs[id]; removed++; break; } // 만료된 구독 정리
          if (i === 2) { failed++; log('ERROR', '푸시 발송 실패', { id, status: e.statusCode, error: String(e.body || e.message) }); }
          else await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
        }
      }
      if (ok) { rec.notified[draw.no] = Date.now(); sent++; }
    }
    writeJSON(SUBS_FILE, subs);
    if (!failed) { state.lastChecked = draw.no; state.at = new Date().toISOString(); writeJSON(STATE_FILE, state); }
    log('INFO', '당첨 확인 완료', { reason, round: draw.no, sent, removed, failed });
    return { round: draw.no, sent, removed, failed };
  } catch (e) {
    log('ERROR', '당첨 확인 실패', { reason, error: String(e.message || e) });
    return { error: 'check failed' };
  } finally { running = false; }
}

// ---------- 내부 스케줄러 ----------
// 토 20:40 ~ 일 12:00(KST)에는 5분마다, 그 외에는 1시간마다 확인.
// 무료 호스팅처럼 서버가 잠드는 환경에서는 .github/workflows/lotto-check.yml 의 외부 크론이 /api/cron/check 를 깨워 호출합니다.
let lastRun = 0;
setInterval(() => {
  const k = new Date(Date.now() + 9 * 3600e3);
  const day = k.getUTCDay(), mins = k.getUTCHours() * 60 + k.getUTCMinutes();
  const hot = (day === 6 && mins >= 20 * 60 + 40) || (day === 0 && mins < 12 * 60);
  if (Date.now() - lastRun >= (hot ? 5 : 60) * 60e3) { lastRun = Date.now(); runCheck('scheduler'); }
}, 60e3);

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const SEC_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'SAMEORIGIN' };
function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(code, Object.assign({ 'Content-Type': type }, SEC_HEADERS, extra));
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
const hits = new Map(); // 간단한 요청 제한 (IP당 분당 60회, API만)
function limited(req) {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const now = Date.now(), h = hits.get(ip) || { n: 0, t: now };
  if (now - h.t > 60e3) { h.n = 0; h.t = now; }
  h.n++; hits.set(ip, h);
  return h.n > 60;
}
function safeEqual(a, b) { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (p.startsWith('/api/')) {
      if (limited(req)) return send(res, 429, { error: 'too many requests' });
      const cacheHdr = { 'Cache-Control': 'public, max-age=60' };
      if (p === '/api/health') return send(res, 200, { ok: true, push: pushReady });
      if (p === '/api/all') return send(res, 200, await getAll(), undefined, cacheHdr);
      if (p === '/api/latest') return send(res, 200, await getLatest(), undefined, cacheHdr);
      const sm = p.match(/^\/api\/stores\/(\d{1,5})$/);
      if (sm) return send(res, 200, await getStores(Number(sm[1])), undefined, cacheHdr);
      if (p === '/api/push/key') return pushReady ? send(res, 200, { key: VAPID_PUBLIC }) : send(res, 404, { error: 'push disabled' });
      if (p === '/api/cron/check') {
        const key = url.searchParams.get('key') || req.headers['x-cron-key'] || '';
        if (!CRON_SECRET || !safeEqual(key, CRON_SECRET)) return send(res, 403, { error: 'forbidden' });
        return send(res, 200, await runCheck('cron'));
      }
      if (req.method === 'POST' && p.startsWith('/api/push/')) {
        if (!pushReady) return send(res, 404, { error: 'push disabled' });
        const body = await readBody(req);
        const subs = readJSON(SUBS_FILE, {});
        if (p === '/api/push/subscribe') {
          if (!validSubscription(body.subscription)) return send(res, 400, { error: 'bad subscription' });
          const id = subId(body.subscription.endpoint);
          subs[id] = { subscription: body.subscription, saved: cleanSaved(body.saved), notified: (subs[id] && subs[id].notified) || {}, at: Date.now() };
          writeJSON(SUBS_FILE, subs);
          return send(res, 200, { ok: true });
        }
        if (p === '/api/push/sync') {
          const id = subId(String(body.endpoint || ''));
          if (!subs[id]) return send(res, 404, { error: 'unknown subscription' });
          subs[id].saved = cleanSaved(body.saved); subs[id].at = Date.now();
          writeJSON(SUBS_FILE, subs);
          return send(res, 200, { ok: true });
        }
        if (p === '/api/push/unsubscribe') {
          delete subs[subId(String(body.endpoint || ''))];
          writeJSON(SUBS_FILE, subs);
          return send(res, 200, { ok: true });
        }
      }
      return send(res, 404, { error: 'not found' });
    }
    // 정적 파일
    let file = path.normalize(path.join(ROOT, decodeURIComponent(p)));
    if (!file.startsWith(ROOT)) return send(res, 403, 'forbidden', 'text/plain');
    if (p.endsWith('/')) file = path.join(file, 'index.html');
    fs.readFile(file, (err, buf) => {
      if (err) return send(res, 404, 'not found', 'text/plain; charset=utf-8');
      const ext = path.extname(file);
      const cc = ext === '.html' || p.endsWith('sw.js') ? 'no-cache' : 'public, max-age=3600';
      send(res, 200, buf, MIME[ext] || 'application/octet-stream', { 'Cache-Control': cc });
    });
  } catch (e) {
    log('ERROR', '요청 처리 오류', { path: p, error: String(e.message || e) });
    send(res, 502, { error: 'upstream unavailable' });
  }
});
server.listen(PORT, () => {
  log('INFO', `LOTTO INSIGHT 서버 시작 :${PORT}`, { push: pushReady, cron: !!CRON_SECRET });
  getAll().catch(() => {});
});
