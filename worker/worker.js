/*
 * LOTTO INSIGHT 알림 서버 (Cloudflare Workers, 무료 요금제용)
 * ------------------------------------------------------------------
 * - 잠들지 않는 서버 + KV 저장소 + 크론(정해진 시간 자동 실행)
 * - 웹 푸시 암호화(RFC 8291)와 VAPID 서명(RFC 8292)을 WebCrypto로 직접 구현
 * - VAPID 키는 처음 실행될 때 서버가 스스로 만들어 KV에 보관 (비밀키를 손으로 입력할 필요 없음)
 *
 * 필요한 설정 (Cloudflare 대시보드)
 *   - KV 네임스페이스 바인딩 이름: LOTTO
 *   - 크론 트리거: "*\/5 11-15 * * 6" (토 20:00~00:59 KST, 5분마다), "0 0-3 * * 0" (일 09~12시 KST)
 */

const DATA_BASE = 'https://smok95.github.io/lotto';
const ALLOWED_ORIGINS = ['https://nicecom0201-cpu.github.io', 'http://localhost:8080'];
const SITE_URL = 'https://nicecom0201-cpu.github.io/lotto-insight/#check';
const VAPID_SUBJECT = 'mailto:lotto-insight@users.noreply.github.com';

// ---------------- 공통 도우미 ----------------
const enc = new TextEncoder();
function b64u(buf) {
  const b = new Uint8Array(buf); let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(s); const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function concat(...parts) {
  const len = parts.reduce((a, p) => a + p.length, 0); const out = new Uint8Array(len); let o = 0;
  parts.forEach((p) => { out.set(p, o); o += p.length; });
  return out;
}
async function sha256hex(s) {
  const h = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, '0')).join('').slice(0, 32);
}
function log(level, msg, extra) { console.log(JSON.stringify({ t: new Date().toISOString(), level, msg, ...extra })); }

// ---------------- VAPID 키 (KV에 1회 생성 후 재사용) ----------------
async function getVapid(env) {
  let v = await env.LOTTO.get('vapid', 'json');
  if (!v) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const pub = await crypto.subtle.exportKey('raw', kp.publicKey);
    v = { publicKey: b64u(pub), privateJwk: await crypto.subtle.exportKey('jwk', kp.privateKey) };
    await env.LOTTO.put('vapid', JSON.stringify(v));
    log('INFO', 'VAPID 키 생성');
  }
  return v;
}
async function vapidHeader(endpoint, vapid) {
  const aud = new URL(endpoint).origin;
  const header = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: VAPID_SUBJECT })));
  const key = await crypto.subtle.importKey('jwk', vapid.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(header + '.' + claims));
  return `vapid t=${header}.${claims}.${b64u(sig)}, k=${vapid.publicKey}`;
}

// ---------------- 웹 푸시 페이로드 암호화 (aes128gcm) ----------------
async function hkdf(salt, ikm, info, bytes) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8));
}
async function encryptPayload(sub, text) {
  const uaPublic = unb64u(sub.keys.p256dh), authSecret = unb64u(sub.keys.auth);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const plain = concat(enc.encode(text), new Uint8Array([2]));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, plain));
  const rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}
async function sendPush(env, sub, payload) {
  const vapid = await getVapid(env);
  const body = await encryptPayload(sub, JSON.stringify(payload));
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await vapidHeader(sub.endpoint, vapid),
      'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
      TTL: '86400', Urgency: 'high'
    },
    body
  });
  return res.status;
}

// ---------------- 입력 검사 ----------------
function validSubscription(s) {
  return s && typeof s.endpoint === 'string' && /^https:\/\//.test(s.endpoint) && s.endpoint.length < 1000 &&
    s.keys && typeof s.keys.p256dh === 'string' && s.keys.p256dh.length < 200 && typeof s.keys.auth === 'string' && s.keys.auth.length < 100;
}
function cleanSaved(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.slice(0, 500).filter((s) => s && Number.isInteger(s.round) && Array.isArray(s.nums) && s.nums.length === 6 &&
    new Set(s.nums).size === 6 && s.nums.every((n) => Number.isInteger(n) && n >= 1 && n <= 45))
    .map((s) => ({ round: s.round, nums: s.nums.slice().sort((a, b) => a - b), savedAt: Number(s.savedAt) || Date.now() }));
}
function validDraw(d) {
  return d && Number.isInteger(d.draw_no) && Array.isArray(d.numbers) && d.numbers.length === 6 && new Set(d.numbers).size === 6 &&
    d.numbers.every((n) => Number.isInteger(n) && n >= 1 && n <= 45) && Number.isInteger(d.bonus_no) && !d.numbers.includes(d.bonus_no) &&
    typeof d.date === 'string';
}
function rankOf(game, nums, bonus) {
  const s = new Set(nums), m = game.filter((n) => s.has(n)).length, b = game.includes(bonus);
  return m === 6 ? 1 : (m === 5 && b) ? 2 : m === 5 ? 3 : m === 4 ? 4 : m === 3 ? 5 : 0;
}
function salesClose(dateStr) { const [y, m, d] = dateStr.slice(0, 10).split('-').map(Number); return Date.UTC(y, m - 1, d, 11, 0); } // 토 20:00 KST

// ---------------- 당첨 확인 & 발송 ----------------
const RANK_TEXT = {
  1: '축하드립니다! 이번 주 1등 당첨번호 6개가 모두 일치했습니다!',
  2: '축하드립니다! 2등에 당첨되었습니다 (5개 + 보너스 일치)',
  3: '축하드립니다! 3등에 당첨되었습니다 (5개 일치)',
  4: '축하드립니다! 4등에 당첨되었습니다 (4개 일치)',
  5: '축하드립니다! 5등에 당첨되었습니다 (3개 일치)',
  0: '이번 주는 아쉽게 당첨되지 않았습니다. 다음 주를 기대해 보세요!'
};
async function fetchLatest() {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(DATA_BASE + '/results/latest.json', { cf: { cacheTtl: 30 } });
      if (r.ok) { const d = await r.json(); if (validDraw(d)) return d; }
    } catch (e) { /* 재시도 */ }
    await new Promise((res) => setTimeout(res, 1500 * (i + 1)));
  }
  throw new Error('latest unavailable');
}
async function runCheck(env, reason) {
  const draw = await fetchLatest();
  const state = (await env.LOTTO.get('state', 'json')) || { lastChecked: 0 };
  if (draw.draw_no <= state.lastChecked) return { round: draw.draw_no, status: 'already-checked' };
  if (salesClose(draw.date) > Date.now()) return { status: 'future-data' };
  const close = salesClose(draw.date);
  let sent = 0, removed = 0, failed = 0, cursor;
  do {
    const page = await env.LOTTO.list({ prefix: 'sub:', cursor });
    for (const k of page.keys) {
      const rec = await env.LOTTO.get(k.name, 'json');
      if (!rec) continue;
      rec.notified = rec.notified || {};
      if (rec.notified[draw.draw_no]) continue; // 같은 회차 중복 발송 방지
      const mine = (rec.saved || []).filter((s) => s.round === draw.draw_no && s.savedAt < close);
      if (!mine.length) continue;
      const ranks = mine.map((s) => rankOf(s.nums, draw.numbers, draw.bonus_no));
      const wins = ranks.filter((r) => r), best = wins.length ? Math.min(...wins) : 0;
      const payload = {
        title: best ? `제${draw.draw_no}회 ${best}등 당첨!` : `제${draw.draw_no}회 당첨 결과`,
        body: RANK_TEXT[best] + (wins.length > 1 ? ` (당첨 ${wins.length}게임)` : ''),
        round: draw.draw_no, rank: best, url: SITE_URL
      };
      let ok = false;
      for (let i = 0; i < 3 && !ok; i++) {
        try {
          const st = await sendPush(env, rec.subscription, payload);
          if (st >= 200 && st < 300) ok = true;
          else if (st === 404 || st === 410) { await env.LOTTO.delete(k.name); removed++; break; } // 만료된 구독 정리
          else if (i === 2) { failed++; log('ERROR', '푸시 발송 실패', { status: st }); }
        } catch (e) { if (i === 2) { failed++; log('ERROR', '푸시 발송 오류', { error: String(e) }); } }
        if (!ok && i < 2) await new Promise((res) => setTimeout(res, 1500 * (i + 1)));
      }
      if (ok) { rec.notified[draw.draw_no] = Date.now(); await env.LOTTO.put(k.name, JSON.stringify(rec)); sent++; }
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  if (!failed) await env.LOTTO.put('state', JSON.stringify({ lastChecked: draw.draw_no, at: new Date().toISOString() }));
  const result = { reason, round: draw.draw_no, sent, removed, failed };
  log('INFO', '당첨 확인 완료', result);
  return result;
}

// ---------------- HTTP ----------------
function cors(req) {
  const o = req.headers.get('Origin');
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(o) ? o : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400', Vary: 'Origin'
  };
}
function json(req, code, obj) {
  return new Response(JSON.stringify(obj), { status: code, headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff', ...cors(req) } });
}
async function readBody(req) {
  const text = await req.text();
  if (text.length > 64 * 1024) throw new Error('too large');
  return JSON.parse(text || '{}');
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url), p = url.pathname;
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
    try {
      if (p === '/' || p === '/api/health') return json(req, 200, { ok: true, service: 'lotto-insight-push' });
      if (p === '/api/push/key') return json(req, 200, { key: (await getVapid(env)).publicKey });
      if (req.method === 'POST' && p.startsWith('/api/push/')) {
        const origin = req.headers.get('Origin');
        if (origin && !ALLOWED_ORIGINS.includes(origin)) return json(req, 403, { error: 'forbidden' });
        const body = await readBody(req);
        if (p === '/api/push/subscribe') {
          if (!validSubscription(body.subscription)) return json(req, 400, { error: 'bad subscription' });
          const id = 'sub:' + await sha256hex(body.subscription.endpoint);
          const prev = await env.LOTTO.get(id, 'json');
          await env.LOTTO.put(id, JSON.stringify({ subscription: body.subscription, saved: cleanSaved(body.saved), notified: (prev && prev.notified) || {}, at: Date.now() }));
          // 처음 켰을 때 확인용 알림 1회
          if (!prev) ctx.waitUntil(sendPush(env, body.subscription, { title: 'LOTTO INSIGHT', body: '토요일 결과 알림이 켜졌습니다. 추첨 후 저장번호 결과를 알려드릴게요.', url: SITE_URL }).catch(() => {}));
          return json(req, 200, { ok: true });
        }
        if (p === '/api/push/sync') {
          const id = 'sub:' + await sha256hex(String(body.endpoint || ''));
          const rec = await env.LOTTO.get(id, 'json');
          if (!rec) return json(req, 404, { error: 'unknown subscription' });
          rec.saved = cleanSaved(body.saved); rec.at = Date.now();
          await env.LOTTO.put(id, JSON.stringify(rec));
          return json(req, 200, { ok: true });
        }
        if (p === '/api/push/unsubscribe') {
          await env.LOTTO.delete('sub:' + await sha256hex(String(body.endpoint || '')));
          return json(req, 200, { ok: true });
        }
      }
      return json(req, 404, { error: 'not found' });
    } catch (e) {
      log('ERROR', '요청 처리 오류', { path: p, error: String(e && e.message || e) });
      return json(req, 500, { error: 'server error' });
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCheck(env, 'cron:' + event.cron).catch((e) => log('ERROR', '당첨 확인 실패', { error: String(e) })));
  }
};

