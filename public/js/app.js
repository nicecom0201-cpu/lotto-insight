/* LOTTO INSIGHT 화면 로직 */
{
  'use strict';
  const E = window.LottoEngine;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];

  // ---------------- 데이터 제공처 (서버 → 공개 데이터 → 내장 스냅샷 순) ----------------
  const REMOTE = 'https://smok95.github.io/lotto';
  const SRC = {
    all: ['api/all', REMOTE + '/results/all.json', 'data/all.json'],
    latest: ['api/latest', REMOTE + '/results/latest.json'],
    stores: (n) => ['api/stores/' + n, REMOTE + '/winning-stores/' + n + '.json', 'data/stores/' + n + '.json']
  };
  async function getJSON(urls, timeout = 8000) {
    for (const u of urls) {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), timeout);
      try {
        const res = await fetch(u, { signal: ctl.signal, cache: 'no-cache' });
        if (!res.ok) continue;
        const type = res.headers.get('content-type') || '';
        if (type.includes('text/html')) continue; // 서버 없는 정적 호스팅의 대체 페이지
        return { data: await res.json(), src: u };
      } catch (e) { /* 다음 제공처 시도 */ } finally { clearTimeout(t); }
    }
    throw new Error('data unavailable');
  }

  // ---------------- 저장소 ----------------
  const store = {
    get(k, d) { try { const v = localStorage.getItem('li.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('li.' + k, JSON.stringify(v)); } catch (e) { /* 저장 불가 환경 */ } }
  };

  const S = {
    draws: [], byNo: new Map(), analysis: null, games: null, savedNow: false,
    saved: store.get('saved', []), notified: store.get('notified', {}), sound: store.get('sound', true),
    storesCache: new Map(), storesRound: null, region: '전체', histNo: null, histShown: 20,
    push: { supported: false, key: null, on: false }
  };

  // ---------------- 시간 (대한민국 표준시) ----------------
  const KST = 9 * 3600e3;
  const WD = ['일', '월', '화', '수', '목', '금', '토'];
  function kst(ms) { const d = new Date(ms + KST); return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds(), wd: d.getUTCDay() }; }
  function at(dateStr, h, m) { const [y, mo, d] = dateStr.split('-').map(Number); return Date.UTC(y, mo - 1, d, h, m) - KST; }
  function addDays(dateStr, n) { const [y, mo, d] = dateStr.split('-').map(Number); return new Date(Date.UTC(y, mo - 1, d + n)).toISOString().slice(0, 10); }
  const p2 = (n) => String(n).padStart(2, '0');
  const dotDate = (s) => s ? s.replace(/-/g, '.') : '';
  const won = (n) => Number(n || 0).toLocaleString('ko-KR');
  const DRAW_H = 20, DRAW_M = 35, CLOSE_H = 20; // 판매 마감 20:00, 추첨 20:35경

  function schedule(now = Date.now()) {
    const last = S.draws[S.draws.length - 1];
    if (!last) return null;
    let round = last.no + 1, date = addDays(last.date, 7);
    while (at(addDays(date, 7), DRAW_H, DRAW_M) <= now) { round++; date = addDays(date, 7); }
    const drawTime = at(date, DRAW_H, DRAW_M), close = at(date, CLOSE_H, 0);
    return { round, date, drawTime, close, waiting: now >= drawTime, target: now < close ? round : round + 1, targetDate: now < close ? date : addDays(date, 7) };
  }
  function closeOf(round) {
    const d = S.byNo.get(round);
    if (d) return at(d.date, CLOSE_H, 0);
    const last = S.draws[S.draws.length - 1];
    return at(addDays(last.date, 7 * (round - last.no)), CLOSE_H, 0);
  }
  function dateOf(round) {
    const d = S.byNo.get(round); if (d) return d.date;
    const last = S.draws[S.draws.length - 1];
    return addDays(last.date, 7 * (round - last.no));
  }

  // ---------------- 공통 렌더 도우미 ----------------
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const COLORS = ['#fbc400', '#69c8f2', '#ff7272', '#aaaaaa', '#b0d840'];
  const ball = (n, cls = '') => `<span class="ball ${cls}" style="--c:${COLORS[Math.min(4, Math.floor((n - 1) / 10))]}">${n}</span>`;
  const icon = (id, cls = '') => `<svg class="ic ${cls}"><use href="#${id}"/></svg>`;
  let toastT;
  function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), 2400); }

  // ---------------- 라우팅 ----------------
  const VIEWS = ['home', 'saved', 'check', 'stores', 'history', 'lab'];
  function route() {
    const v = VIEWS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'home';
    $$('.view').forEach((el) => { el.hidden = el.dataset.view !== v; });
    $$('[data-nav]').forEach((a) => a.classList.toggle('on', a.dataset.nav === v || ((v === 'history' || v === 'lab') && a.dataset.nav === 'home')));
    if (v === 'saved') renderSaved();
    if (v === 'check') renderCheck();
    if (v === 'stores') renderStoresPage();
    if (v === 'history') renderHistory();
    if (v === 'lab') renderSlip();
    window.scrollTo({ top: 0 });
  }

  // ---------------- 시계·카운트다운 ----------------
  function tick() {
    const now = Date.now(), k = kst(now);
    $('#today').textContent = `${k.y}년 ${k.m}월 ${k.d}일 ${WD[k.wd]}요일`;
    $('#clock').textContent = `${p2(k.h)}:${p2(k.mi)}:${p2(k.s)}`;
    const sc = schedule(now);
    if (!sc) return;
    const dk = kst(sc.drawTime);
    $('#drawRound').textContent = `제${sc.round}회`;
    const cd = $('#countdown');
    if (!sc.waiting) {
      $('#drawMsg').innerHTML = `이번 주 로또 추첨일은 <b>${dk.m}월 ${dk.d}일 ${WD[dk.wd]}요일</b>입니다.`;
      $('#drawStatus').textContent = now >= sc.close ? '판매 마감 · 추첨 대기' : '추첨까지';
      let r = Math.max(0, Math.floor((sc.drawTime - now) / 1000));
      const D = Math.floor(r / 86400); r %= 86400;
      $('#cdD').textContent = D; $('#cdH').textContent = p2(Math.floor(r / 3600)); $('#cdM').textContent = p2(Math.floor(r % 3600 / 60)); $('#cdS').textContent = p2(r % 60);
      cd.classList.remove('wait');
    } else {
      $('#drawMsg').innerHTML = `제${sc.round}회 추첨이 끝났습니다. <b>당첨번호 발표를 기다리고 있습니다.</b>`;
      $('#drawStatus').textContent = '결과 확인 중';
      ['#cdD', '#cdH', '#cdM', '#cdS'].forEach((s, i) => { $(s).textContent = i ? '00' : '0'; });
      cd.classList.add('wait');
    }
    if (S.games && S.gamesRound !== sc.target) { S.games = null; $('#pickBody').innerHTML = '<button class="btn-main" id="btnGen" type="button">5게임 추천번호 받기</button>'; }
    if (!S.games) $('#pickSub').textContent = `제${sc.target}회 · 5게임 · 5,000원 기준`;
  }

  // ---------------- 날씨 (Open-Meteo, 키 불필요) ----------------
  const WMO = (c, day) => {
    if (c === 0) return [day ? 'w-sun' : 'w-moon', '맑음'];
    if (c <= 2) return ['w-partly', c === 1 ? '대체로 맑음' : '구름 조금'];
    if (c === 3) return ['w-cloud', '흐림'];
    if (c === 45 || c === 48) return ['w-fog', '안개'];
    if (c >= 51 && c <= 57) return ['w-rain', '이슬비'];
    if (c >= 61 && c <= 67) return ['w-rain', '비'];
    if (c >= 71 && c <= 77) return ['w-snow', '눈'];
    if (c >= 80 && c <= 82) return ['w-rain', '소나기'];
    if (c === 85 || c === 86) return ['w-snow', '눈 소나기'];
    if (c >= 95) return ['w-storm', '뇌우'];
    return ['w-cloud', '흐림'];
  };
  let geo = store.get('geo', null);
  async function loadWeather() {
    const lat = geo ? geo.lat : 37.5665, lon = geo ? geo.lon : 126.978;
    $('#wPlace').textContent = geo ? '현재 위치' : '서울';
    try {
      const { data } = await getJSON([`https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}&current=temperature_2m,weather_code,is_day&timezone=Asia%2FSeoul`], 7000);
      const c = data && data.current;
      if (!c || typeof c.temperature_2m !== 'number') throw new Error('no weather');
      const [ic, desc] = WMO(c.weather_code, c.is_day);
      $('#wIcon').innerHTML = `<use href="#${ic}"/>`;
      $('#wTemp').textContent = `${Math.round(c.temperature_2m * 10) / 10}°C`;
      $('#wDesc').textContent = desc;
    } catch (e) {
      $('#wIcon').innerHTML = '<use href="#w-cloud"/>';
      $('#wTemp').textContent = '—';
      $('#wDesc').textContent = '날씨 정보를 불러올 수 없습니다';
    }
  }
  $('#wLocate').addEventListener('click', () => {
    if (geo) { geo = null; store.set('geo', null); loadWeather(); toast('서울 날씨로 표시합니다'); return; }
    if (!navigator.geolocation) { toast('이 브라우저는 위치를 지원하지 않습니다'); return; }
    navigator.geolocation.getCurrentPosition(
      (p) => { geo = { lat: p.coords.latitude, lon: p.coords.longitude }; store.set('geo', geo); loadWeather(); toast('현재 위치 날씨로 표시합니다'); },
      () => toast('위치 권한이 없어 서울 날씨를 표시합니다'),
      { timeout: 8000, maximumAge: 600000 }
    );
  });

  // ---------------- 추천번호 ----------------
  function ensureAnalysis() {
    const ver = S.draws.length ? S.draws[S.draws.length - 1].no : 0;
    if (!S.analysis || S.analysis.version !== ver) {
      S.analysis = E.analyze(S.draws.map((d) => ({ draw_no: d.no, numbers: d.nums, bonus_no: d.bonus, date: d.date, divisions: d.divisions, total_sales_amount: d.sales, winners_combination: d.combo })));
      window.LottoInsight = { analysis: S.analysis };
      console.info('[LOTTO INSIGHT] 분석 완료', { 회차: ver, ms: S.analysis.ms, 반영신호: S.analysis.appliedSignals, ML: S.analysis.ml, 백테스트: S.analysis.backtest, 카이제곱: S.analysis.stats.chiSquare });
    }
    return S.analysis;
  }
  async function generate() {
    if (!S.draws.length) { toast('당첨 데이터를 불러오는 중입니다'); return; }
    const body = $('#pickBody');
    body.innerHTML = '<div class="loading"><span class="spin"></span>역대 데이터를 분석하고 있습니다</div>';
    const t0 = performance.now();
    await new Promise((r) => setTimeout(r, 30));
    try {
      const sc = schedule();
      // 회차 번호를 씨앗으로 써서 같은 회차에는 언제 눌러도 같은 5게임이 나옵니다
      const res = E.generate(ensureAnalysis(), { seed: sc.target * 7919 + 1013, trials: 20000 });
      S.games = res.games; S.gamesRound = sc.target;
      const keys = new Set(S.saved.map((x) => x.round + ':' + x.nums.join(',')));
      S.savedNow = res.games.every((g) => keys.has(sc.target + ':' + g.join(',')));
      if (window.LottoInsight) window.LottoInsight.lastReport = res.report;
      const wait = Math.max(0, 900 - (performance.now() - t0));
      setTimeout(renderPick, wait);
    } catch (e) {
      console.error(e);
      body.innerHTML = '<button class="btn-main" id="btnGen" type="button">5게임 추천번호 받기</button>';
      toast('번호 생성 중 오류가 발생했습니다. 다시 시도해 주세요');
    }
  }
  function renderPick() {
    const sc = schedule();
    $('#pickSub').textContent = `제${sc.target}회 고정 번호 · 5게임 · 5,000원 기준`;
    $('#pickBody').innerHTML = `
      <div class="games">${S.games.map((g, i) => `<div class="game" style="animation-delay:${i * 70}ms"><span class="lbl">${'ABCDE'[i]}</span><div class="balls">${g.map((n) => ball(n)).join('')}</div></div>`).join('')}</div>
      <div class="actions">
        <button class="btn primary" type="button" data-act="save" ${S.savedNow ? 'disabled' : ''}>${icon('i-bookmark', 's')}${S.savedNow ? '저장 완료' : '5게임 전체 저장'}</button>
        <button class="btn" type="button" data-act="copy">${icon('i-copy', 's')}번호 복사</button>
      </div>`;
  }
  $('#pickBody').addEventListener('click', async (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.id === 'btnGen') return generate();
    if (b.dataset.act === 'save') return saveGames();
    if (b.dataset.act === 'copy') {
      const sc = schedule();
      const text = `LOTTO INSIGHT 제${sc.target}회 추천번호\n` + S.games.map((g, i) => `${'ABCDE'[i]}  ${g.map(p2).join(' ')}`).join('\n');
      try { await navigator.clipboard.writeText(text); toast('5게임 번호를 복사했습니다'); }
      catch (err) {
        const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0'; document.body.appendChild(ta); ta.select();
        let ok = false; try { ok = document.execCommand('copy'); } catch (x) { ok = false; }
        ta.remove(); toast(ok ? '5게임 번호를 복사했습니다' : '복사할 수 없는 환경입니다. 번호를 길게 눌러 복사해 주세요');
      }
    }
  });

  // ---------------- 저장번호 ----------------
  function saveGames() {
    const sc = schedule(), now = Date.now();
    const keys = new Set(S.saved.map((s) => s.round + ':' + s.nums.join(',')));
    let added = 0;
    S.games.forEach((g) => {
      const k = sc.target + ':' + g.join(',');
      if (keys.has(k)) return;
      keys.add(k); added++;
      S.saved.push({ id: now.toString(36) + Math.random().toString(36).slice(2, 7), round: sc.target, nums: g.slice(), savedAt: now });
    });
    store.set('saved', S.saved);
    S.savedNow = true; renderPick(); renderCounts(); pushSync();
    toast(added ? `제${sc.target}회 번호로 ${added}게임을 저장했습니다` : '이미 저장된 번호입니다');
  }
  function resultOf(item) {
    const d = S.byNo.get(item.round);
    if (!d) return null;
    if (item.savedAt >= closeOf(item.round)) return { late: true };
    return E.rankOf(item.nums, d.nums, d.bonus);
  }
  function rankPill(r) {
    if (!r) return '<span class="pill wait">추첨 전</span>';
    if (r.late) return '<span class="pill">추첨 후 저장</span>';
    return r.rank ? `<span class="pill win">${r.rank}등 당첨</span>` : '<span class="pill lose">미당첨</span>';
  }
  function groupByRound() {
    const m = new Map();
    S.saved.forEach((s) => { if (!m.has(s.round)) m.set(s.round, []); m.get(s.round).push(s); });
    return [...m.entries()].sort((a, b) => b[0] - a[0]);
  }
  function renderSaved() {
    const el = $('#savedList');
    $('#btnClearAll').hidden = !S.saved.length;
    if (!S.saved.length) {
      el.innerHTML = `<div class="card empty">${icon('i-bookmark')}<p>아직 저장한 번호가 없습니다.</p><a href="#home">추천번호 받으러 가기</a></div>`;
      return;
    }
    el.innerHTML = groupByRound().map(([round, items]) => {
      const d = S.byNo.get(round);
      const head = d ? `${dotDate(d.date)} 추첨` : `${dotDate(dateOf(round))} 추첨 예정`;
      return `<div class="round-block"><div class="round-h"><b>제${round}회</b><span class="muted">${head}</span></div>
        ${items.map((it, i) => {
          const r = resultOf(it); const hit = r && !r.late ? new Set(r.matched) : null;
          const k = kst(it.savedAt);
          return `<div class="saved-row"><span class="lbl muted">${'ABCDEFGHIJ'[i] || i + 1}</span>
            <div class="balls">${it.nums.map((n) => ball(n, 'sm' + (hit ? (hit.has(n) ? ' hit' : ' dim') : ''))).join('')}</div>
            <div class="meta"><small>${k.m}.${k.d} 저장</small>${rankPill(r)}<button class="icon-btn" type="button" data-del="${esc(it.id)}" aria-label="삭제">${icon('i-trash', 's')}</button></div></div>`;
        }).join('')}</div>`;
    }).join('');
  }
  $('#savedList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-del]'); if (!b) return;
    S.saved = S.saved.filter((s) => s.id !== b.dataset.del);
    store.set('saved', S.saved); renderSaved(); renderCounts(); pushSync(); toast('번호를 삭제했습니다');
  });
  $('#btnClearAll').addEventListener('click', () => {
    confirmBox('저장번호 전체 삭제', `저장한 ${S.saved.length}게임을 모두 삭제합니다. 삭제한 번호는 되돌릴 수 없습니다.`, '전체 삭제', () => {
      S.saved = []; store.set('saved', S.saved); renderSaved(); renderCounts(); pushSync(); toast('저장번호를 모두 삭제했습니다');
    });
  });

  // ---------------- 당첨확인 ----------------
  function roundSummary(round) {
    const items = S.saved.filter((s) => s.round === round);
    const res = items.map(resultOf).filter((r) => r && !r.late);
    if (!res.length) return null;
    const wins = res.filter((r) => r.rank);
    const best = wins.length ? Math.min(...wins.map((r) => r.rank)) : 0;
    const bestItem = items.find((it) => { const r = resultOf(it); return r && !r.late && r.rank === best; });
    return { round, items, results: res, wins: wins.length, best, bestItem };
  }
  function renderCheck() {
    const last = S.draws[S.draws.length - 1];
    if (!last) { $('#latestCard').innerHTML = '<p class="muted">데이터를 불러오는 중입니다.</p>'; return; }
    const sum = roundSummary(last.no), d1 = last.divisions[0] || {};
    $('#latestCard').innerHTML = `<div class="card-h"><h2>제${last.no}회 당첨번호</h2><span class="muted">${dotDate(last.date)}</span></div>
      <div class="latest-balls">${last.nums.map((n) => ball(n)).join('')}<span class="plus">+</span>${ball(last.bonus)}</div>
      <p class="muted">${d1.winners ? `1등 ${won(d1.winners)}게임 · 1게임당 ${won(d1.prize)}원` : '1등 당첨자 없음'}</p>
      <div class="check-row"><b>내 번호</b>${sum ? `${rankPill({ rank: sum.best })}<span class="muted">${sum.results.length}게임 중 ${sum.wins}게임 당첨</span>` : '<span class="muted">이 회차에 저장한 번호가 없습니다</span>'}</div>`;
    const rounds = groupByRound().map(([r]) => r).filter((r) => S.byNo.has(r));
    const sums = rounds.map(roundSummary).filter(Boolean);
    $('#checkList').innerHTML = sums.length ? sums.map((s) => `<div class="check-row"><b>제${s.round}회</b>${rankPill({ rank: s.best })}<span class="muted">${s.results.length}게임 중 ${s.wins}게임 당첨</span><button class="btn-ghost" type="button" data-show="${s.round}" style="margin-left:auto">결과 보기</button></div>`).join('')
      : `<div class="empty">${icon('i-check')}<p>추첨이 끝난 저장번호가 아직 없습니다.<br>저장한 번호는 추첨 후 자동으로 확인됩니다.</p></div>`;
    $('#soundToggle').checked = !!S.sound;
    renderPushUI();
  }
  $('#checkList').addEventListener('click', (e) => { const b = e.target.closest('[data-show]'); if (b) showResult(+b.dataset.show, false); });
  $('#soundToggle').addEventListener('change', (e) => { S.sound = e.target.checked; store.set('sound', S.sound); });

  // 새로 확인된 회차 → 팝업 (같은 회차는 한 번만)
  function runChecks() {
    const rounds = groupByRound().map(([r]) => r).filter((r) => S.byNo.has(r) && !S.notified[r]);
    const done = rounds.filter((r) => roundSummary(r));
    if (!done.length) return;
    done.forEach((r) => { S.notified[r] = Date.now(); });
    store.set('notified', S.notified);
    showResult(Math.max(...done), true);
  }

  // ---------------- 홀로그램 결과 팝업 ----------------
  function showResult(round, withFx) {
    const s = roundSummary(round), d = S.byNo.get(round);
    if (!s || !d) return;
    const r = s.best, item = s.bestItem, res = resultOf(item), hit = new Set(res.matched);
    const div = d.divisions[r - 1] || {};
    let title, sub, ic;
    if (r === 1) { title = '축하드립니다! 이번 주 1등 당첨번호 6개가 모두 일치했습니다!'; ic = 'i-crown'; }
    else if (r) { title = `축하드립니다! 제${round}회 ${r}등에 당첨되었습니다!`; ic = 'i-trophy'; }
    else { title = '이번 주는 아쉽게 당첨되지 않았습니다. 다음 주를 기대해 보세요!'; ic = 'i-cal'; }
    if (r) {
      sub = `맞힌 번호 ${res.matched.length}개${res.bonusHit ? ' + 보너스' : ''} · 당첨 게임 ${s.wins}개` +
        (div.prize ? `<br>1게임당 당첨금 ${won(div.prize)}원 · 수령 방법은 동행복권에서 확인하세요` : '<br>당첨금은 동행복권에서 확인하세요');
    } else sub = `제${round}회 · 저장한 ${s.results.length}게임을 모두 확인했습니다`;
    const parts = withFx ? [10, 40, 28, 22, 16, 12][r] : 0;
    const pHtml = parts ? `<div class="particles">${Array.from({ length: parts }, () => `<i style="left:${Math.random() * 100}%;animation-delay:${(Math.random() * 2.4).toFixed(2)}s;animation-duration:${(2 + Math.random() * 1.6).toFixed(2)}s"></i>`).join('')}</div>` : '';
    openModal(`<div class="holo r${r}"><div class="holo-in">${pHtml}
      <div class="medal">${icon(ic)}</div>
      <h3>${title}</h3><p>${sub}</p>
      <div class="balls">${d.nums.map((n) => ball(n, 'sm' + (hit.has(n) ? ' hit' : ''))).join('')}<span class="plus">+</span>${ball(d.bonus, 'sm' + (res.bonusHit ? ' hit' : ''))}</div>
      <p style="font-size:13px">내 번호 ${item.nums.map(p2).join(' ')}</p>
      <button class="btn" type="button" data-close>확인</button></div></div>`);
    if (withFx && S.sound) { playSound(r); if (navigator.vibrate) { try { navigator.vibrate(r === 1 ? [300, 120, 300, 120, 600] : r ? [180, 90, 180] : [60]); } catch (e) { /* 미지원 */ } } }
  }
  let actx;
  function playSound(rank) {
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      if (actx.state === 'suspended') actx.resume();
      const notes = rank === 1 ? [523, 659, 784, 1047, 1319] : rank ? [523, 659, 784, 1047] : [392, 330];
      notes.forEach((f, i) => {
        const o = actx.createOscillator(), g = actx.createGain(), t = actx.currentTime + i * (rank ? 0.13 : 0.28);
        o.type = rank ? 'triangle' : 'sine'; o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(rank ? 0.18 : 0.1, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + (rank ? 0.5 : 0.7));
        o.connect(g).connect(actx.destination); o.start(t); o.stop(t + 0.8);
      });
    } catch (e) { /* 소리 재생 불가 환경 */ }
  }

  // ---------------- 모달 ----------------
  function openModal(html) { $('#modalBox').innerHTML = html; $('#modal').hidden = false; const b = $('#modalBox button'); if (b) b.focus(); }
  function closeModal() { $('#modal').hidden = true; $('#modalBox').innerHTML = ''; }
  $('#modal').addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#modal').hidden) closeModal(); });
  function confirmBox(title, msg, okText, onOk) {
    openModal(`<div class="confirm"><h2>${esc(title)}</h2><p>${esc(msg)}</p><div class="actions"><button class="btn" type="button" data-close>취소</button><button class="btn primary" type="button" id="cfOk">${esc(okText)}</button></div></div>`);
    $('#cfOk').addEventListener('click', () => { closeModal(); onOk(); });
  }

  // ---------------- 1등 당첨지역 ----------------
  const REGIONS = ['전남광주', '서울', '경기', '인천', '부산', '대구', '광주', '대전', '울산', '세종', '강원', '충북', '충남', '전북', '전남', '경북', '경남', '제주'];
  function regionOf(addr) {
    const a = String(addr || '');
    if (a.includes('dhlottery') || a.startsWith('동행복권')) return '인터넷';
    const first = a.split(' ')[0];
    return REGIONS.find((r) => first.startsWith(r)) || first.slice(0, 2) || '기타';
  }
  async function loadStores(n) {
    if (S.storesCache.has(n)) return S.storesCache.get(n);
    let list = null;
    try { const { data } = await getJSON(SRC.stores(n)); if (Array.isArray(data)) list = data; } catch (e) { list = null; }
    if (list) S.storesCache.set(n, list);
    return list;
  }
  const storeRow = (s) => `<div class="store"><span class="reg">${esc(regionOf(s.address))}</span><div><b>${esc(s.name)}</b><small>${esc(s.address)}</small></div><span class="badge">${esc(s.combination || '—')}</span></div>`;
  async function renderStoreSummary() {
    const last = S.draws[S.draws.length - 1]; if (!last) return;
    const d1 = last.divisions[0] || {};
    $('#storeSumMeta').textContent = `${last.no}회 | 1등 당첨 ${d1.winners ? won(d1.winners) + '게임' : '없음'}`;
    const list = await loadStores(last.no);
    const box = $('#storeSumDetail');
    if (!list || (!list.length && d1.winners)) { $('#storeSumMeta').textContent = `${last.no}회 | 집계 중`; box.innerHTML = '<p class="muted">당첨 판매점이 아직 발표되지 않았습니다.</p>'; return; }
    box.innerHTML = list.slice(0, 5).map(storeRow).join('') + `<a class="more-link" href="#stores">전체 ${list.length}곳 보기${icon('i-chev', 's')}</a>`;
  }
  $('#storeSumBtn').addEventListener('click', (e) => {
    const b = e.currentTarget, open = b.getAttribute('aria-expanded') !== 'true';
    b.setAttribute('aria-expanded', String(open)); $('#storeSumDetail').hidden = !open;
  });
  async function renderStoresPage() {
    const last = S.draws[S.draws.length - 1]; if (!last) return;
    const n = S.storesRound || last.no; S.storesRound = n;
    $('#stRound').textContent = `${n}회`;
    $('#stPrev').disabled = n <= 1; $('#stNext').disabled = n >= last.no;
    const body = $('#storesBody'), d = S.byNo.get(n), d1 = (d && d.divisions[0]) || {};
    body.innerHTML = '<div class="card loading"><span class="spin"></span>불러오는 중</div>';
    const list = await loadStores(n);
    if (S.storesRound !== n) return;
    const combo = (d && d.combo) || {};
    const meta = `<div class="card-h"><h2>제${n}회 · ${dotDate(d && d.date)}</h2><span class="muted">1등 ${d1.winners ? won(d1.winners) + '게임' : '없음'}${combo.auto || combo.manual || combo.semi_auto ? ` · 자동 ${combo.auto || 0} · 수동 ${combo.manual || 0} · 반자동 ${combo.semi_auto || 0}` : ''}</span></div>`;
    if (!list || (!list.length && d1.winners)) { body.innerHTML = `<article class="card">${meta}<p class="muted">집계 중 · 당첨 판매점 정보가 아직 없습니다.</p></article>`; return; }
    if (!list.length) { body.innerHTML = `<article class="card">${meta}<p class="muted">이 회차는 1등 당첨자가 없습니다.</p></article>`; return; }
    const counts = {}; list.forEach((s) => { const r = regionOf(s.address); counts[r] = (counts[r] || 0) + 1; });
    const regs = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
    if (S.region !== '전체' && !counts[S.region]) S.region = '전체';
    const shown = S.region === '전체' ? list : list.filter((s) => regionOf(s.address) === S.region);
    body.innerHTML = `<article class="card">${meta}<div class="regions">${['전체', ...regs].map((r) => `<button type="button" data-reg="${esc(r)}" class="${r === S.region ? 'on' : ''}">${esc(r)} ${r === '전체' ? list.length : counts[r]}</button>`).join('')}</div>${shown.map(storeRow).join('')}</article>`;
  }
  $('#storesBody').addEventListener('click', (e) => { const b = e.target.closest('[data-reg]'); if (b) { S.region = b.dataset.reg; renderStoresPage(); } });
  $('#stPrev').addEventListener('click', () => { S.storesRound--; renderStoresPage(); });
  $('#stNext').addEventListener('click', () => { S.storesRound++; renderStoresPage(); });

  // ---------------- 당첨금 표 ----------------
  function prizeTable(d) {
    let total = 0, ok = false;
    const rows = [1, 2, 3, 4, 5].map((r) => {
      const v = d.divisions[r - 1] || {};
      const has = typeof v.prize === 'number' && typeof v.winners === 'number';
      const t = has ? v.prize * v.winners : 0; if (has) { total += t; ok = true; }
      return `<tr><td>${r}등</td><td>${has ? won(v.winners) : '—'}</td><td>${has ? won(v.prize) : '—'}</td><td>${has ? won(t) : '—'}</td></tr>`;
    }).join('');
    return `<div class="scroll"><table><thead><tr><th>등수</th><th>당첨 게임 수</th><th>1게임당 (원)</th><th>총 당첨금 (원)</th></tr></thead><tbody>${rows}</tbody></table></div>
      <div class="total"><span>1~5등 전체 당첨금</span><b>${ok ? won(total) + '원' : '—'}</b></div>`;
  }
  function renderPrizes() {
    const last = S.draws[S.draws.length - 1]; if (!last) return;
    $('#prizeRound').textContent = `제${last.no}회 · ${dotDate(last.date)}`;
    $('#prizeTable').classList.remove('muted');
    $('#prizeTable').innerHTML = prizeTable(last);
  }

  // ---------------- 역대 당첨번호 ----------------
  function renderHistory() {
    const last = S.draws[S.draws.length - 1]; if (!last) return;
    const n = S.histNo || last.no, d = S.byNo.get(n);
    $('#histInput').max = last.no;
    const c = d.combo || {}, d1 = d.divisions[0] || {};
    $('#histCard').innerHTML = `<div class="hist-top"><b>제${n}회</b><span class="muted">${dotDate(d.date)} 추첨</span></div>
      <div class="latest-balls">${d.nums.map((x) => ball(x)).join('')}<span class="plus">+</span>${ball(d.bonus)}</div>
      <p class="muted">1등 ${d1.winners ? won(d1.winners) + '게임' : '당첨자 없음'}${c.auto || c.manual || c.semi_auto ? ` · 자동 ${c.auto || 0} · 수동 ${c.manual || 0} · 반자동 ${c.semi_auto || 0}` : ''}${d.sales ? ` · 총 판매액 ${won(d.sales)}원` : ''}</p>
      ${prizeTable(d)}`;
    const rows = S.draws.slice(-S.histShown).reverse();
    $('#histList').innerHTML = rows.map((x) => `<div class="hist-row" data-no="${x.no}" role="button" tabindex="0"><b>${x.no}회</b><div class="balls">${x.nums.map((k) => ball(k, 'sm')).join('')}<span class="plus">+</span>${ball(x.bonus, 'sm')}</div><small>${dotDate(x.date)}</small></div>`).join('');
    $('#histMore').hidden = S.histShown >= S.draws.length;
  }
  $('#histList').addEventListener('click', (e) => { const r = e.target.closest('[data-no]'); if (r) { S.histNo = +r.dataset.no; renderHistory(); window.scrollTo({ top: 0, behavior: 'smooth' }); } });
  $('#histList').addEventListener('keydown', (e) => { if (e.key === 'Enter') { const r = e.target.closest('[data-no]'); if (r) r.click(); } });
  $('#histMore').addEventListener('click', () => { S.histShown += 30; renderHistory(); });
  $('#histForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = parseInt($('#histInput').value, 10), last = S.draws[S.draws.length - 1];
    if (!v || !S.byNo.has(v)) { toast(`1회부터 ${last.no}회까지 입력할 수 있습니다`); return; }
    S.histNo = v; renderHistory();
  });

  // ---------------- 번호 진단실 ----------------
  const labPick = new Set();
  function renderSlip() {
    $('#slip').innerHTML = Array.from({ length: 45 }, (_, i) => {
      const n = i + 1, on = labPick.has(n);
      return `<button type="button" data-n="${n}" class="${on ? 'on' : ''}" style="--c:${COLORS[Math.min(4, Math.floor(i / 10))]}" aria-pressed="${on}" ${!on && labPick.size >= 6 ? 'disabled' : ''}>${n}</button>`;
    }).join('');
    $('#labCount').textContent = `${labPick.size} / 6`;
    $('#labRun').disabled = labPick.size !== 6;
  }
  $('#slip').addEventListener('click', (e) => {
    const b = e.target.closest('[data-n]'); if (!b) return;
    const n = +b.dataset.n; labPick.has(n) ? labPick.delete(n) : labPick.size < 6 && labPick.add(n);
    renderSlip();
  });
  $('#labClear').addEventListener('click', () => { labPick.clear(); renderSlip(); });
  const eok = (v) => v >= 1e8 ? `${(v / 1e8).toFixed(1)}억 원` : `${won(Math.round(v / 1e4))}만 원`;
  function diagCard(r, label) {
    const pos = Math.max(2, Math.min(98, 100 - r.popularPct));
    const diff = r.expectedPrize / r.averagePrize - 1;
    const verdict = r.patterns.length ? `<p class="warn">${r.patterns.map(esc).join('<br>')}</p>` :
      diff > 0.03 ? `<p class="good">평균 조합보다 사람들이 덜 고르는 번호입니다. 1등이 되면 더 많이 받을 가능성이 큽니다.</p>` :
      diff < -0.03 ? `<p class="warn">사람들이 많이 고르는 번호가 섞여 있습니다. 1등이 되면 나눠 가질 사람이 늘어납니다.</p>` : '';
    return `<div class="diag">
      <div class="round-h"><b>${esc(label)}</b><div class="balls">${r.nums.map((n) => ball(n, 'sm')).join('')}</div></div>
      <div class="diag-big"><span class="muted">1등 시 예상 수령액</span><b>${eok(r.expectedPrize)}</b><span class="pill ${diff >= 0 ? 'win' : 'lose'}">평균 대비 ${diff >= 0 ? '+' : ''}${Math.round(diff * 100)}%</span></div>
      <div class="meter" aria-hidden="true"><i style="left:${pos}%"></i></div>
      <div class="meter-l"><span>덜 고르는 번호</span><span>많이 고르는 번호</span></div>
      <div class="diag-row"><span>사람들이 고르는 정도</span><b>${r.popularPct <= 50 ? `많이 고르는 쪽 상위 ${Math.max(1, Math.round(r.popularPct))}%` : `덜 고르는 쪽 상위 ${Math.max(1, Math.round(100 - r.popularPct))}%`}</b></div>
      <div class="diag-row"><span>1등 시 예상 공동 당첨자</span><b>${r.expectedOthers.toFixed(1)}명 (평균 ${r.averageOthers.toFixed(1)}명)</b></div>
      <div class="diag-row"><span>1등 확률</span><b>8,145,060분의 1 (모든 조합 동일)</b></div>
      ${verdict}</div>`;
  }
  function runDiag(list) {
    if (!S.draws.length) { toast('당첨 데이터를 불러오는 중입니다'); return; }
    const a = ensureAnalysis();
    const res = list.map(([label, nums]) => [label, E.diagnose(a, nums)]);
    const r0 = res[0][1];
    $('#labResult').innerHTML = `<div class="card-h"><h2>진단 결과</h2><span class="muted">1등 총액 추정 ${eok(r0.poolEstimate)} · 판매 ${won(Math.round(r0.gamesEstimate / 1e4))}만 게임</span></div>` +
      res.map(([label, r]) => diagCard(r, label)).join('');
    if (window.innerWidth <= 760) $('#labResult').scrollIntoView({ behavior: 'smooth' });
  }
  $('#labRun').addEventListener('click', () => runDiag([['내 번호', [...labPick]]]));
  $('#labWeek').addEventListener('click', () => {
    if (!S.draws.length) { toast('당첨 데이터를 불러오는 중입니다'); return; }
    const sc = schedule();
    const games = E.generate(ensureAnalysis(), { seed: sc.target * 7919 + 1013, monteCarlo: false }).games;
    runDiag(games.map((g, i) => [`제${sc.target}회 ${'ABCDE'[i]}`, g]));
  });

  function renderCounts() {
    $('#scSaved').textContent = `${S.saved.length}게임`;
    const last = S.draws[S.draws.length - 1];
    if (last) {
      $('#scHistory').textContent = `1~${last.no}회`;
      const s = roundSummary(last.no);
      $('#scCheck').textContent = s ? (s.best ? `${last.no}회 ${s.best}등` : `${last.no}회 미당첨`) : `${last.no}회 발표`;
    }
  }

  // ---------------- 웹 푸시 ----------------
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const standalone = window.matchMedia && matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  let swReg = null;
  async function initPush() {
    if (!('serviceWorker' in navigator)) return;
    try { swReg = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }); swReg.update().catch(() => {}); } catch (e) { swReg = null; return; }
    if (!('PushManager' in window)) return;
    try {
      const res = await fetch('api/push/key', { cache: 'no-cache' });
      if (!res.ok) return;
      const j = await res.json(); if (!j.key) return;
      S.push.key = j.key; S.push.supported = true;
      const sub = await swReg.pushManager.getSubscription();
      S.push.on = !!sub && Notification.permission === 'granted';
    } catch (e) { /* 서버 없음 */ }
    renderPushUI();
  }
  function renderPushUI() {
    const t = $('#pushToggle'), h = $('#pushHint');
    $('#pushRow').hidden = !S.push.supported; // 알림 서버가 연결된 경우에만 표시
    t.checked = S.push.on; t.disabled = !S.push.supported;
    if (!S.push.supported) h.textContent = isIOS && !standalone ? '아이폰은 공유 → 홈 화면에 추가 후 앱에서 켤 수 있어요' : '알림 서버가 연결된 사이트에서 사용할 수 있어요';
    else if (typeof Notification !== 'undefined' && Notification.permission === 'denied') h.textContent = '브라우저 설정에서 알림이 차단되어 있습니다';
    else h.textContent = S.push.on ? '토요일 추첨 후 결과를 알려드립니다' : '저장번호의 당첨 결과를 추첨 후 알려드려요';
  }
  const savedPayload = () => S.saved.map((s) => ({ round: s.round, nums: s.nums, savedAt: s.savedAt }));
  function b64ToU8(b64) { const p = '='.repeat((4 - b64.length % 4) % 4); const raw = atob((b64 + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(raw, (c) => c.charCodeAt(0)); }
  async function post(url, body) { const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); if (!r.ok) throw new Error(url + ' ' + r.status); return r.json().catch(() => ({})); }
  $('#pushToggle').addEventListener('change', async (e) => {
    const want = e.target.checked;
    try {
      if (want) {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') throw new Error('denied');
        const sub = await swReg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8(S.push.key) });
        await post('api/push/subscribe', { subscription: sub.toJSON(), saved: savedPayload() });
        S.push.on = true; toast('토요일 결과 알림을 켰습니다');
      } else {
        const sub = await swReg.pushManager.getSubscription();
        if (sub) { await post('api/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {}); await sub.unsubscribe(); }
        S.push.on = false; toast('결과 알림을 껐습니다');
      }
    } catch (err) {
      S.push.on = !want ? S.push.on : false;
      toast(String(err.message) === 'denied' ? '알림 권한이 허용되지 않았습니다' : '알림 설정 중 오류가 발생했습니다');
    }
    renderPushUI();
  });
  async function pushSync() {
    if (!S.push.on || !swReg) return;
    try { const sub = await swReg.pushManager.getSubscription(); if (sub) await post('api/push/sync', { endpoint: sub.endpoint, saved: savedPayload() }); } catch (e) { /* 다음 저장 때 재시도 */ }
  }

  // ---------------- 데이터 로딩·자동 갱신 ----------------
  function setDraws(raw) {
    const v = E.validateDraws(raw);
    if (!v.draws.length) throw new Error('empty');
    if (v.missing.length || v.issues.length) console.warn('[LOTTO INSIGHT] 데이터 검사', { 누락: v.missing, 오류: v.issues });
    S.draws = v.draws; S.byNo = new Map(v.draws.map((d) => [d.no, d]));
  }
  function renderAll() {
    renderPrizes(); renderStoreSummary(); renderCounts(); tick();
    const v = location.hash.slice(1);
    if (v === 'saved') renderSaved(); if (v === 'check') renderCheck(); if (v === 'history') renderHistory(); if (v === 'stores') renderStoresPage();
  }
  async function refreshLatest() {
    if (!S.draws.length) return;
    try {
      const { data } = await getJSON(SRC.latest);
      const v = E.validateDraws([data]); const d = v.draws[0], last = S.draws[S.draws.length - 1];
      if (!d || d.no <= last.no) return;
      if (d.no === last.no + 1) { S.draws.push(d); S.byNo.set(d.no, d); }
      else { const { data: all } = await getJSON(SRC.all); setDraws(all); }
      S.storesRound = null; S.histNo = null;
      renderAll(); runChecks();
    } catch (e) { /* 다음 주기에 재시도 */ }
  }
  let lastPoll = 0;
  function poll() {
    const sc = schedule(); if (!sc) return;
    const gap = sc.waiting ? 60e3 : 30 * 60e3; // 추첨 후 발표 대기 중에는 1분 간격
    if (Date.now() - lastPoll >= gap) { lastPoll = Date.now(); refreshLatest(); }
  }

  async function boot() {
    route();
    window.addEventListener('hashchange', route);
    tick(); setInterval(tick, 1000);
    loadWeather(); setInterval(loadWeather, 15 * 60e3);
    $('#soundToggle').checked = !!S.sound;
    try {
      const { data } = await getJSON(SRC.all, 12000);
      setDraws(data);
    } catch (e) {
      $('#prizeTable').textContent = '당첨 데이터를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.';
      $('#drawMsg').textContent = '당첨 데이터를 불러오지 못했습니다.';
      return;
    }
    renderAll();
    lastPoll = Date.now(); refreshLatest();
    setInterval(poll, 30e3);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { lastPoll = 0; poll(); } });
    runChecks();
    initPush();
  }
  boot();
}
