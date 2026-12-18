/*
 * LOTTO INSIGHT 분석 엔진
 * --------------------------------------------------------------
 * 브라우저와 Node.js(서버) 양쪽에서 같은 파일을 사용합니다.
 *
 * 정직성 원칙
 *  - 공정한 추첨에서 어떤 조합도 1등 확률이 더 높지 않습니다 (1 / 8,145,060).
 *  - 그래서 통계·베이지안·머신러닝 신호는 "과거 회차 백테스트"를 통과했을 때만
 *    번호 가중치에 반영합니다. 통과하지 못하면 가중치 0 (균등 확률)입니다.
 *  - 실제로 도움이 되는 것은 (1) 5게임 사이 번호 중복을 줄여 커버리지를 넓히는 것,
 *    (2) 많은 사람이 고르는 "인기 패턴"을 피해 1등 당첨 시 나눠 갖는 위험을 줄이는 것입니다.
 */
(function (root) {
  'use strict';

  var N = 45, PICK = 6;
  var TOTAL = 8145060; // C(45,6)

  // ---------- 기본 수학 ----------
  function comb(n, k) {
    if (k < 0 || k > n) return 0;
    var r = 1;
    for (var i = 1; i <= k; i++) r = r * (n - k + i) / i;
    return Math.round(r);
  }
  // 1장(1게임)의 등수별 이론 확률
  var TIER_P = {
    1: 1 / TOTAL,
    2: 6 / TOTAL,
    3: (comb(6, 5) * comb(39, 1) - 6) / TOTAL,
    4: comb(6, 4) * comb(39, 2) / TOTAL,
    5: comb(6, 3) * comb(39, 3) / TOTAL
  };
  function hyperMatch(k) { return comb(6, k) * comb(39, 6 - k) / TOTAL; }
  var P_GE3 = hyperMatch(3) + hyperMatch(4) + hyperMatch(5) + hyperMatch(6);

  // 보안 난수 (가능하면 crypto 사용)
  var cryptoObj = (typeof crypto !== 'undefined' && crypto.getRandomValues) ? crypto : null;
  if (!cryptoObj && typeof require === 'function') {
    try { cryptoObj = require('crypto').webcrypto; } catch (e) { cryptoObj = null; }
  }
  var buf = new Uint32Array(256), bufPos = 256;
  function rand() {
    if (!cryptoObj) return Math.random();
    if (bufPos >= buf.length) { cryptoObj.getRandomValues(buf); bufPos = 0; }
    return buf[bufPos++] / 4294967296;
  }
  // 시드 고정 난수 (몬테카를로 재현용)
  function seeded(seed) {
    var s = seed >>> 0;
    return function () {
      s += 0x6D2B79F5; var t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function randomGame(rng) {
    rng = rng || rand;
    var a = []; for (var i = 1; i <= N; i++) a.push(i);
    for (var j = 0; j < PICK; j++) {
      var r = j + Math.floor(rng() * (N - j));
      var t = a[j]; a[j] = a[r]; a[r] = t;
    }
    return a.slice(0, PICK).sort(function (x, y) { return x - y; });
  }

  // 카이제곱 p값 (Wilson–Hilferty 근사)
  function chiSquareP(x, df) {
    var z = (Math.pow(x / df, 1 / 3) - (1 - 2 / (9 * df))) / Math.sqrt(2 / (9 * df));
    return 1 - normCdf(z);
  }
  function normCdf(z) {
    var t = 1 / (1 + 0.2316419 * Math.abs(z));
    var d = 0.3989423 * Math.exp(-z * z / 2);
    var p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
    return z > 0 ? 1 - p : p;
  }
  function quantile(sorted, q) {
    var i = (sorted.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
  }

  // ---------- A. 데이터 검증 ----------
  function validateDraws(raw) {
    var issues = [], ok = [];
    (raw || []).forEach(function (d) {
      if (!d || typeof d.draw_no !== 'number') { issues.push('형식 오류 회차'); return; }
      var nums = (d.numbers || []).slice().sort(function (a, b) { return a - b; });
      var uniq = new Set(nums);
      var valid = nums.length === 6 && uniq.size === 6 && nums.every(function (n) { return Number.isInteger(n) && n >= 1 && n <= N; }) &&
        Number.isInteger(d.bonus_no) && d.bonus_no >= 1 && d.bonus_no <= N && !uniq.has(d.bonus_no);
      if (!valid) { issues.push(d.draw_no + '회 번호 오류'); return; }
      ok.push({
        no: d.draw_no, nums: nums, bonus: d.bonus_no,
        date: String(d.date || '').slice(0, 10),
        divisions: Array.isArray(d.divisions) ? d.divisions : [],
        sales: d.total_sales_amount || 0,
        combo: d.winners_combination || {}
      });
    });
    ok.sort(function (a, b) { return a.no - b.no; });
    var dedup = [];
    ok.forEach(function (d) { if (!dedup.length || dedup[dedup.length - 1].no !== d.no) dedup.push(d); });
    var missing = [];
    for (var i = 1; i < dedup.length; i++) {
      for (var m = dedup[i - 1].no + 1; m < dedup[i].no; m++) missing.push(m);
    }
    if (dedup.length && dedup[0].no !== 1) for (var k = 1; k < dedup[0].no; k++) missing.push(k);
    return { draws: dedup, missing: missing, issues: issues };
  }

  // ---------- 당첨 등수 ----------
  function rankOf(game, nums, bonus) {
    var set = new Set(nums), hit = game.filter(function (n) { return set.has(n); });
    var m = hit.length, b = game.indexOf(bonus) >= 0;
    var rank = m === 6 ? 1 : (m === 5 && b) ? 2 : m === 5 ? 3 : m === 4 ? 4 : m === 3 ? 5 : 0;
    return { rank: rank, matched: hit, bonusHit: b && m === 5 };
  }

  // ---------- 누적 행렬 (데이터 누출 방지의 기반) ----------
  // cum[k][t] = 0..t-1 회차(인덱스)에서 번호 k 출현 횟수 → t 시점 이전 정보만 사용
  function buildCum(draws) {
    var T = draws.length, cum = [];
    for (var k = 0; k <= N; k++) cum.push(new Int32Array(T + 1));
    for (var t = 0; t < T; t++) {
      var s = new Set(draws[t].nums);
      for (var k2 = 1; k2 <= N; k2++) cum[k2][t + 1] = cum[k2][t] + (s.has(k2) ? 1 : 0);
    }
    return cum;
  }

  // ---------- C. 통계 ----------
  function statistics(draws, cum) {
    var T = draws.length, exp = T * PICK / N;
    var freq = [], chi = 0;
    for (var k = 1; k <= N; k++) { var f = cum[k][T]; freq[k] = f; chi += (f - exp) * (f - exp) / exp; }
    var windows = {};
    [10, 30, 50, 100].forEach(function (w) {
      var arr = []; var from = Math.max(0, T - w);
      for (var k = 1; k <= N; k++) arr[k] = cum[k][T] - cum[k][from];
      windows[w] = arr;
    });
    var gap = [];
    for (var k3 = 1; k3 <= N; k3++) {
      var g = 0; for (var t = T - 1; t >= 0; t--) { if (draws[t].nums.indexOf(k3) >= 0) break; g++; }
      gap[k3] = g;
    }
    var sums = draws.map(function (d) { return d.nums.reduce(function (a, b) { return a + b; }, 0); }).sort(function (a, b) { return a - b; });
    var odd = [0, 0, 0, 0, 0, 0, 0], zones = [0, 0, 0, 0, 0], consec = 0;
    var pairs = {}, triples = {};
    draws.forEach(function (d) {
      var o = d.nums.filter(function (n) { return n % 2; }).length; odd[o]++;
      d.nums.forEach(function (n) { zones[Math.min(4, Math.floor((n - 1) / 10))]++; });
      for (var i = 1; i < 6; i++) if (d.nums[i] - d.nums[i - 1] === 1) { consec++; break; }
      for (var a = 0; a < 6; a++) for (var b = a + 1; b < 6; b++) {
        var key = d.nums[a] * 100 + d.nums[b]; pairs[key] = (pairs[key] || 0) + 1;
        for (var c = b + 1; c < 6; c++) { var k4 = key * 100 + d.nums[c]; triples[k4] = (triples[k4] || 0) + 1; }
      }
    });
    function top(obj, n) {
      return Object.keys(obj).map(function (k) { return [+k, obj[k]]; }).sort(function (a, b) { return b[1] - a[1]; }).slice(0, n);
    }
    var pairExp = T * comb(6, 2) / comb(45, 2);
    return {
      draws: T,
      freq: freq,
      windows: windows,
      gap: gap,
      chiSquare: { stat: chi, df: 44, p: chiSquareP(chi, 44) },
      sum: { mean: sums.reduce(function (a, b) { return a + b; }, 0) / T, p05: quantile(sums, 0.05), p95: quantile(sums, 0.95) },
      oddEven: odd,
      zones: zones,
      consecutiveRate: consec / T,
      topPairs: top(pairs, 10), pairExpected: pairExp,
      topTriples: top(triples, 10)
    };
  }

  // ---------- D. 베이지안 ----------
  // 번호별 출현확률 p_k ~ Beta(a0, b0), 사전평균 6/45, 사전강도 STRENGTH회 분량
  function bayesian(draws, cum) {
    var T = draws.length, p0 = PICK / N, STRENGTH = 300;
    var a0 = p0 * STRENGTH, b0 = (1 - p0) * STRENGTH;
    function post(k, from, to) {
      var n = to - from, x = cum[k][to] - cum[k][from];
      var a = a0 + x, b = b0 + n - x, mean = a / (a + b);
      var sd = Math.sqrt(a * b / ((a + b) * (a + b) * (a + b + 1)));
      return { mean: mean, lo: mean - 1.96 * sd, hi: mean + 1.96 * sd };
    }
    var all = [], recent = [], outside = 0, shifted = 0;
    for (var k = 1; k <= N; k++) {
      all[k] = post(k, 0, T); recent[k] = post(k, Math.max(0, T - 100), T);
      if (all[k].lo > p0 || all[k].hi < p0) outside++;
      if (recent[k].lo > all[k].hi || recent[k].hi < all[k].lo) shifted++;
    }
    return { prior: { a: a0, b: b0, mean: p0 }, full: all, recent100: recent, credibleOutsideUniform: outside, recentShifted: shifted };
  }

  // ---------- E. 머신러닝 (로지스틱 회귀) ----------
  // 특징: 최근10/30/100회 빈도, 전체 빈도, 미출현 간격 — 모두 t 시점 이전 데이터만 사용
  function features(draws, cum, t, k) {
    var f10 = (cum[k][t] - cum[k][Math.max(0, t - 10)]) / 10;
    var f30 = (cum[k][t] - cum[k][Math.max(0, t - 30)]) / 30;
    var f100 = (cum[k][t] - cum[k][Math.max(0, t - 100)]) / 100;
    var fall = cum[k][t] / t;
    var g = 0; for (var i = t - 1; i >= 0 && g < 60; i--) { if (cum[k][i + 1] - cum[k][i]) break; g++; }
    var p0 = PICK / N;
    return [1, (f10 - p0) * 4, (f30 - p0) * 6, (f100 - p0) * 10, (fall - p0) * 30, Math.log(1 + g) - 1.8];
  }
  function sigmoid(z) { return 1 / (1 + Math.exp(-z)); }
  function machineLearning(draws, cum) {
    var T = draws.length, START = 100;
    if (T < START + 60) return { trained: false, reason: '데이터 부족' };
    var split = Math.floor(START + (T - START) * 0.7); // 시간 순서 분할: 앞 70% 학습, 뒤 30% 검증
    var X = [], Y = [], Xv = [], Yv = [], idxV = [];
    for (var t = START; t < T; t++) {
      var s = new Set(draws[t].nums);
      for (var k = 1; k <= N; k++) {
        var x = features(draws, cum, t, k), y = s.has(k) ? 1 : 0;
        if (t < split) { X.push(x); Y.push(y); } else { Xv.push(x); Yv.push(y); idxV.push([t, k]); }
      }
    }
    var D = X[0].length, w = new Float64Array(D), p0 = PICK / N;
    w[0] = Math.log(p0 / (1 - p0));
    var lr = 0.5, L2 = 1e-3;
    for (var ep = 0; ep < 120; ep++) {
      var grad = new Float64Array(D);
      for (var i = 0; i < X.length; i++) {
        var z = 0; for (var d = 0; d < D; d++) z += w[d] * X[i][d];
        var e = sigmoid(z) - Y[i];
        for (var d2 = 0; d2 < D; d2++) grad[d2] += e * X[i][d2];
      }
      for (var d3 = 0; d3 < D; d3++) w[d3] -= lr * (grad[d3] / X.length + (d3 ? L2 * w[d3] : 0));
    }
    // 검증: 로그손실 (모델 vs 기준 6/45)
    var llM = 0, llB = 0, eps = 1e-9;
    var byDraw = {};
    for (var j = 0; j < Xv.length; j++) {
      var zz = 0; for (var d4 = 0; d4 < D; d4++) zz += w[d4] * Xv[j][d4];
      var p = sigmoid(zz);
      llM += -(Yv[j] * Math.log(p + eps) + (1 - Yv[j]) * Math.log(1 - p + eps));
      llB += -(Yv[j] * Math.log(p0) + (1 - Yv[j]) * Math.log(1 - p0));
      var tk = idxV[j]; (byDraw[tk[0]] = byDraw[tk[0]] || []).push([tk[1], p]);
    }
    // 검증 회차마다 모델 상위 6개 번호의 적중 수
    var hits = [], ge3 = 0;
    Object.keys(byDraw).forEach(function (t) {
      var top6 = byDraw[t].sort(function (a, b) { return b[1] - a[1]; }).slice(0, 6).map(function (x) { return x[0]; });
      var h = rankOf(top6, draws[+t].nums, draws[+t].bonus).matched.length;
      hits.push(h); if (h >= 3) ge3++;
    });
    var meanHit = hits.reduce(function (a, b) { return a + b; }, 0) / hits.length;
    var expHit = 36 / 45, sdHit = Math.sqrt(6 * (6 / 45) * (39 / 45) * (39 / 44)) / Math.sqrt(hits.length);
    var z = (meanHit - expHit) / sdHit;
    var gain = (llB - llM) / Xv.length;
    return {
      trained: true, weights: Array.from(w), trainDraws: split - START, testDraws: T - split,
      logLossModel: llM / Xv.length, logLossBaseline: llB / Xv.length, logLossGain: gain,
      testMeanHit: meanHit, expectedHit: expHit, z: z,
      testGe3Rate: ge3 / hits.length, randomGe3Rate: P_GE3,
      passed: gain > 0 && z > 1.96 // 두 기준을 모두 통과해야 반영
    };
  }

  // ---------- F. 과거 회차 백테스트 (통계 전략) ----------
  function backtest(draws, cum) {
    var T = draws.length, FROM = Math.max(100, T - 400);
    var strategies = {
      hot30: function (t) { return rankNums(function (k) { return cum[k][t] - cum[k][t - 30]; }); },
      hot100: function (t) { return rankNums(function (k) { return cum[k][t] - cum[k][t - 100]; }); },
      cold100: function (t) { return rankNums(function (k) { return -(cum[k][t] - cum[k][t - 100]); }); },
      overdue: function (t) {
        return rankNums(function (k) { var g = 0; for (var i = t - 1; i >= 0; i--) { if (cum[k][i + 1] - cum[k][i]) break; g++; } return g; });
      }
    };
    function rankNums(score) {
      var a = []; for (var k = 1; k <= N; k++) a.push([k, score(k) + rand() * 1e-6]);
      return a.sort(function (x, y) { return y[1] - x[1]; }).slice(0, 6).map(function (x) { return x[0]; });
    }
    var out = {}, n = T - FROM;
    var expHit = 36 / 45, sd = Math.sqrt(6 * (6 / 45) * (39 / 45) * (39 / 44)) / Math.sqrt(n);
    Object.keys(strategies).forEach(function (name) {
      var tot = 0, ge3 = 0;
      for (var t = FROM; t < T; t++) {
        var g = strategies[name](t), h = rankOf(g, draws[t].nums, draws[t].bonus).matched.length;
        tot += h; if (h >= 3) ge3++;
      }
      var mean = tot / n, z = (mean - expHit) / sd;
      out[name] = { meanHit: mean, ge3Rate: ge3 / n, z: z, passed: z > 2.5 }; // 4개 전략 다중비교 → 더 엄격한 기준
    });
    return { draws: n, expectedHit: expHit, randomGe3Rate: P_GE3, strategies: out };
  }

  // ---------- 인기 패턴 점수 (낮을수록 다른 사람과 겹칠 가능성 낮음) ----------
  function popularity(g, allowRun) {
    var s = 0;
    var le31 = g.filter(function (n) { return n <= 31; }).length;
    if (le31 === 6) s += 2;                           // 생일 번호만으로 구성
    var run = 1, maxRun = 1;
    for (var i = 1; i < 6; i++) { run = (g[i] - g[i - 1] === 1) ? run + 1 : 1; if (run > maxRun) maxRun = run; }
    if (maxRun >= 3 && !allowRun) s += 3;             // 3연속 이상
    var d = g[1] - g[0], ap = true;
    for (var j = 2; j < 6; j++) if (g[j] - g[j - 1] !== d) ap = false;
    if (ap) s += 5;                                   // 등차수열
    var cols = new Set(g.map(function (n) { return (n - 1) % 7; }));
    var rows = new Set(g.map(function (n) { return Math.floor((n - 1) / 7); }));
    if (cols.size <= 2 || rows.size <= 2) s += 3;     // 용지에서 한 줄 패턴
    var ends = {}; g.forEach(function (n) { ends[n % 10] = (ends[n % 10] || 0) + 1; });
    if (Object.keys(ends).some(function (k) { return ends[k] >= 4; })) s += 2;
    var lucky = g.filter(function (n) { return n === 7 || n % 10 === 7; }).length;
    if (lucky >= 3) s += 1;
    return s;
  }

  // ---------- H. 사람들의 번호 선호도 추정 ----------
  // 당첨번호는 무작위지만 "당첨자 수"는 사람들이 고른 번호에 따라 달라집니다.
  // 회차별 (실제 5등 당첨자 / 무작위였다면 기대되는 5등 당첨자) 비율을
  // 그 회차 6개 번호의 인기도 합으로 설명하는 릿지 회귀로 번호별 인기도를 구합니다.
  function popularityModel(draws) {
    var P5 = comb(6, 3) * comb(39, 3) / TOTAL, rows = [];
    draws.forEach(function (d) {
      var dv = d.divisions;
      if (d.no < 100 || !d.sales || !dv[4] || !dv[4].winners) return;
      rows.push({ nums: d.nums, y: Math.log(dv[4].winners / (d.sales / 1000 * P5)) });
    });
    if (rows.length < 100) return null;
    var n = rows.length, ym = rows.reduce(function (a, r) { return a + r.y; }, 0) / n;
    var xm = new Float64Array(N); rows.forEach(function (r) { r.nums.forEach(function (k) { xm[k - 1] += 1 / n; }); });
    var A = [], b = new Float64Array(N);
    for (var i = 0; i < N; i++) A.push(new Float64Array(N));
    rows.forEach(function (r) {
      var x = new Float64Array(N); for (var i2 = 0; i2 < N; i2++) x[i2] = -xm[i2];
      r.nums.forEach(function (k) { x[k - 1] += 1; });
      for (var a = 0; a < N; a++) { if (!x[a]) continue; b[a] += x[a] * (r.y - ym); for (var c = 0; c < N; c++) A[a][c] += x[a] * x[c]; }
    });
    for (var d2 = 0; d2 < N; d2++) A[d2][d2] += 5; // 릿지
    // 가우스 소거
    for (var col = 0; col < N; col++) {
      var piv = col; for (var r2 = col + 1; r2 < N; r2++) if (Math.abs(A[r2][col]) > Math.abs(A[piv][col])) piv = r2;
      var t = A[col]; A[col] = A[piv]; A[piv] = t; var tb = b[col]; b[col] = b[piv]; b[piv] = tb;
      for (var r3 = col + 1; r3 < N; r3++) { var f = A[r3][col] / A[col][col]; if (!f) continue; for (var c2 = col; c2 < N; c2++) A[r3][c2] -= f * A[col][c2]; b[r3] -= f * b[col]; }
    }
    var beta = new Float64Array(N);
    for (var r4 = N - 1; r4 >= 0; r4--) { var sum = b[r4]; for (var c3 = r4 + 1; c3 < N; c3++) sum -= A[r4][c3] * beta[c3]; beta[r4] = sum / A[r4][r4]; }
    var out = [0]; for (var k = 0; k < N; k++) out.push(beta[k]);
    return { beta: out, draws: n };
  }

  // ---------- 전체 분석 (데이터가 바뀔 때 한 번) ----------
  function analyze(rawDraws) {
    var t0 = Date.now();
    var v = validateDraws(rawDraws), draws = v.draws;
    var cum = buildCum(draws);
    var st = statistics(draws, cum);
    var by = bayesian(draws, cum);
    var ml = machineLearning(draws, cum);
    var pop = popularityModel(draws);
    var bt = backtest(draws, cum);
    // 검증 통과한 신호만 가중치에 반영
    var T = draws.length, weights = [], applied = [];
    for (var k = 1; k <= N; k++) weights[k] = 1;
    if (ml.passed) {
      applied.push('ml');
      for (var k2 = 1; k2 <= N; k2++) {
        var x = features(draws, cum, T, k2), z = 0;
        for (var d = 0; d < x.length; d++) z += ml.weights[d] * x[d];
        weights[k2] *= sigmoid(z) / (PICK / N);
      }
    }
    Object.keys(bt.strategies).forEach(function (name) {
      if (bt.strategies[name].passed) applied.push(name); // 통과 시 기록 (현재 데이터에서는 통과 사례 없음이 정상)
    });
    var past = new Set(draws.map(function (d) { return d.nums.join(','); }));
    return {
      version: T ? draws[T - 1].no : 0,
      draws: draws, missing: v.missing, issues: v.issues,
      stats: st, bayes: by, ml: ml, backtest: bt,
      weights: weights, appliedSignals: applied, crowd: pop,
      pastFirstPrize: past,
      ms: Date.now() - t0
    };
  }

  // ---------- G. 5게임 생성 및 최적화 ----------
  // 8,145,060개 모든 추첨 결과를 대입해 계산한 결과, "5게임 중 하나라도 5등 이상"
  // 확률은 5게임이 번호를 하나도 겹치지 않을 때(30개 번호 사용) 최대 11.87%입니다.
  // 그래서 겹침 0을 필수 조건으로 둡니다.
  function structurallyOk(g, st) {
    var sum = g.reduce(function (a, b) { return a + b; }, 0);
    if (sum < st.sum.p05 || sum > st.sum.p95) return false;
    var odd = g.filter(function (n) { return n % 2; }).length;
    if (odd === 0 || odd === 6) return false;
    var zones = [0, 0, 0, 0, 0]; g.forEach(function (n) { zones[Math.min(4, Math.floor((n - 1) / 10))]++; });
    if (Math.max.apply(null, zones) >= 4) return false;
    return true;
  }
  function overlap(a, b) { var s = new Set(a), c = 0; b.forEach(function (n) { if (s.has(n)) c++; }); return c; }

  // 가중치 비복원 추출로 count개 번호 선택
  function pickWeighted(weights, count, rng) {
    var pool = []; for (var k = 1; k <= N; k++) pool.push(k);
    var out = [];
    while (out.length < count) {
      var tot = 0; pool.forEach(function (n) { tot += weights[n]; });
      var r = rng() * tot, i = 0;
      for (; i < pool.length - 1; i++) { r -= weights[pool[i]]; if (r <= 0) break; }
      out.push(pool[i]); pool.splice(i, 1);
    }
    return out;
  }
  function shuffle(a, rng) {
    for (var i = a.length - 1; i > 0; i--) { var j = Math.floor(rng() * (i + 1)); var t = a[i]; a[i] = a[j]; a[j] = t; }
    return a;
  }

  // 5게임 세트의 정확한 확률 (모든 추첨 결과 대입, 약 1초)
  function exactSetProbability(games) {
    function pc(x) { x = x - ((x >>> 1) & 0x55555555); x = (x & 0x33333333) + ((x >>> 2) & 0x33333333); return (((x + (x >>> 4)) & 0x0F0F0F0F) * 0x01010101) >>> 24; }
    var lo = games.map(function (g) { return g.reduce(function (m, n) { return n <= 30 ? m | (1 << n) : m; }, 0) >>> 0; });
    var hi = games.map(function (g) { return g.reduce(function (m, n) { return n > 30 ? m | (1 << (n - 31)) : m; }, 0) >>> 0; });
    var any = 0, tot = 0, d = [0, 0, 0, 0, 0, 0];
    for (d[0] = 1; d[0] <= 40; d[0]++) for (d[1] = d[0] + 1; d[1] <= 41; d[1]++) for (d[2] = d[1] + 1; d[2] <= 42; d[2]++)
      for (d[3] = d[2] + 1; d[3] <= 43; d[3]++) for (d[4] = d[3] + 1; d[4] <= 44; d[4]++) for (d[5] = d[4] + 1; d[5] <= 45; d[5]++) {
        var L = 0, H = 0;
        for (var i = 0; i < 6; i++) { var n = d[i]; if (n <= 30) L |= 1 << n; else H |= 1 << (n - 31); }
        for (var g = 0; g < games.length; g++) { if (pc((lo[g] & L) >>> 0) + pc((hi[g] & H) >>> 0) >= 3) { any++; break; } }
        tot++;
      }
    return any / tot;
  }

  function monteCarlo(games, trials, seed) {
    var rng = seeded(seed || 20021207), any3 = 0, tiers = [0, 0, 0, 0, 0, 0];
    for (var i = 0; i < trials; i++) {
      var d = randomGame(rng), pool = []; for (var k = 1; k <= N; k++) if (d.indexOf(k) < 0) pool.push(k);
      var bonus = pool[Math.floor(rng() * pool.length)], best = 0;
      games.forEach(function (g) { var r = rankOf(g, d, bonus).rank; if (r && (!best || r < best)) best = r; });
      if (best) { tiers[best]++; if (best <= 5) any3++; }
    }
    return { trials: trials, anyPrizeRate: any3 / trials, tiers: tiers.map(function (x) { return x / trials; }) };
  }

  // ---------- 2-2-1-1 모양 (사용자 요청) ----------
  // 번대 = 1~9, 10~19, 20~29, 30~39, 40~45 (십의 자리 기준)
  // 한 게임: 두 번대에서 2개씩 + 다른 두 번대에서 1개씩, 나머지 한 번대는 비움.
  // 실제 1등 번호에서 가장 많이 나온 모양(39.5%). 당첨 확률은 다른 조합과 같음.
  var decadeOf = function (n) { return Math.floor(n / 10); };
  function shape2211(g) {
    var c = [0, 0, 0, 0, 0]; g.forEach(function (n) { c[decadeOf(n)]++; });
    return c.slice().sort(function (a, b) { return b - a; }).join('') === '22110';
  }
  function build2211(w, rng) {
    var pool = [[], [], [], [], []];
    for (var n = 1; n <= N; n++) pool[decadeOf(n)].push(n);
    var games = [];
    for (var gi = 0; gi < 5; gi++) {
      var order = shuffle([0, 1, 2, 3, 4], rng); // order[0]: 빈 번대, [1],[2]: 2개, [3],[4]: 1개
      var need = [];
      need[order[0]] = 0; need[order[1]] = 2; need[order[2]] = 2; need[order[3]] = 1; need[order[4]] = 1;
      var g = [];
      for (var d = 0; d < 5; d++) {
        for (var k = 0; k < need[d]; k++) {
          var cand = pool[d]; if (!cand.length) return null;
          var tot = 0; cand.forEach(function (x) { tot += w[x]; });
          var r = rng() * tot, i = 0;
          for (; i < cand.length - 1; i++) { r -= w[cand[i]]; if (r <= 0) break; }
          g.push(cand[i]); cand.splice(i, 1);
        }
      }
      games.push(g.sort(function (a, b) { return a - b; }));
    }
    return games;
  }

  // opts.seed 를 주면 같은 회차에는 항상 같은 5게임이 나옵니다 (회차별 고정 번호)
  function generate(analysis, opts) {
    opts = opts || {};
    var rng = opts.seed != null ? seeded(opts.seed) : rand;
    var st = analysis.stats, w = [];
    // 번호 가중치 = 검증 통과 신호(없으면 균등) × 사람들이 덜 고르는 번호 선호
    // (당첨 확률은 같지만, 1등이 되면 당첨금을 나눌 사람이 줄어듦)
    var crowd = analysis.crowd ? analysis.crowd.beta : null;
    for (var k = 1; k <= N; k++) w[k] = analysis.weights[k] * (crowd ? Math.exp(-20 * crowd[k]) : (k > 31 ? 1.5 : 1));
    var best = null, bestScore = Infinity, found = 0;
    for (var attempt = 0; attempt < 20000 && found < 40; attempt++) {
      var games = build2211(w, rng);
      if (!games) continue;
      var nums = [].concat.apply([], games);
      var ok = games.every(function (g) {
        return structurallyOk(g, st) && popularity(g, true) < 3 && !analysis.pastFirstPrize.has(g.join(','));
      });
      if (!ok) continue;
      found++;
      var crowdScore = crowd ? nums.reduce(function (a, n) { return a + crowd[n]; }, 0) * 40 : -nums.filter(function (n) { return n > 31; }).length * 0.25;
      var score = games.reduce(function (a, g) { return a + popularity(g, true); }, 0) + crowdScore;
      if (score < bestScore) { bestScore = score; best = games; }
    }
    if (!best) { // 조건을 못 맞춘 극단적 경우에도 겹침 0은 지킴
      var all = shuffle(pickWeighted(w, 30, rng), rng); best = [];
      for (var gj = 0; gj < 5; gj++) best.push(all.slice(gj * 6, gj * 6 + 6).sort(function (a, b) { return a - b; }));
    }
    best.sort(function (a, b) { return a[0] - b[0]; });
    // 유효성 검사
    var keys = new Set(), maxOv = 0;
    best.forEach(function (g) {
      if (g.length !== 6 || new Set(g).size !== 6 || g.some(function (n) { return n < 1 || n > 45; })) throw new Error('invalid game');
      keys.add(g.join(','));
    });
    if (keys.size !== 5) throw new Error('duplicate game');
    for (var a = 0; a < 5; a++) for (var b = a + 1; b < 5; b++) maxOv = Math.max(maxOv, overlap(best[a], best[b]));
    if (maxOv !== 0) throw new Error('overlap');
    var distinct = new Set([].concat.apply([], best)).size;
    var shapeOk = best.every(shape2211);
    var mc = opts.monteCarlo === false ? null : monteCarlo(best, opts.trials || 20000);
    return {
      games: best,
      report: {
        seed: opts.seed, shape2211: shapeOk, distinctNumbers: distinct, maxPairOverlap: maxOv,
        popularity: best.map(popularity), crowdScore: crowd ? [].concat.apply([], best).reduce(function (a, n) { return a + crowd[n]; }, 0) : null, highNumbers: [].concat.apply([], best).filter(function (n) { return n > 31; }).length,
        anyPrize5GamesExact: 0.118679, // 겹침 0인 모든 세트에서 동일 (전수 계산값)
        monteCarlo: mc,
        appliedSignals: analysis.appliedSignals.slice()
      }
    };
  }

  // ---------- I. 번호 진단: 1등이 되면 몇 명과 나누고 얼마를 받나 ----------
  // 1등 당첨자 수 = 판매 게임 수 / 8,145,060 × exp(CROWD_C × 조합 인기점수)
  // CROWD_C 는 100~1251회 실제 1등 당첨자 수로 포아송 회귀해 얻은 값 (95% 구간 1.52~2.99)
  var CROWD_C = 2.276;
  var pctCache = null;
  function diagnose(analysis, nums) {
    var g = nums.slice().sort(function (a, b) { return a - b; });
    var crowd = analysis.crowd ? analysis.crowd.beta : null;
    var draws = analysis.draws, last = draws[draws.length - 1];
    var score = crowd ? g.reduce(function (a, n) { return a + crowd[n]; }, 0) : 0;
    if (!pctCache && crowd) {
      var rng = seeded(4506), arr = [];
      for (var i = 0; i < 20000; i++) arr.push(randomGame(rng).reduce(function (a, n) { return a + crowd[n]; }, 0));
      pctCache = arr.sort(function (a, b) { return a - b; });
    }
    var below = 0; if (pctCache) { while (below < pctCache.length && pctCache[below] < score) below++; }
    var popularPct = pctCache ? 100 - below / pctCache.length * 100 : 50; // 상위 몇 % 인기
    var flags = [];
    var pat = popularity(g);
    if (g.every(function (n) { return n <= 31; })) flags.push('6개 모두 1~31 (생일 번호로 많이 고르는 범위)');
    var run = 1, maxRun = 1; for (var j = 1; j < 6; j++) { run = g[j] - g[j - 1] === 1 ? run + 1 : 1; maxRun = Math.max(maxRun, run); }
    if (maxRun >= 3) flags.push(maxRun + '개 연속 번호 (많은 사람이 고르는 패턴)');
    var d = g[1] - g[0], ap = true; for (var k = 2; k < 6; k++) if (g[k] - g[k - 1] !== d) ap = false;
    if (ap) flags.push('같은 간격 번호 (예: 5, 10, 15…)');
    var cols = new Set(g.map(function (n) { return (n - 1) % 7; })), rows = new Set(g.map(function (n) { return Math.floor((n - 1) / 7); }));
    if (cols.size <= 2 || rows.size <= 2) flags.push('용지에서 한 줄로 이어지는 모양');
    if (analysis.pastFirstPrize.has(g.join(','))) flags.push('과거 1등 번호와 똑같음 (따라 사는 사람이 많음)');
    // 패턴 조합은 데이터로 배수를 잴 수 없어 보수적으로 가산
    var mult = Math.exp(CROWD_C * score) * (1 + 0.5 * pat) * (analysis.pastFirstPrize.has(g.join(',')) ? 1.3 : 1);
    // 판매량·1등 총액은 최근 10회 평균으로 이번 주 추정
    var recent = draws.slice(-10), games = 0, pool = 0, cnt = 0;
    recent.forEach(function (x) {
      if (!x.sales) return; var d1 = x.divisions[0] || {};
      games += x.sales / 1000; if (d1.prize && d1.winners) { pool += d1.prize * d1.winners; } cnt++;
    });
    games /= Math.max(1, cnt); pool /= Math.max(1, cnt);
    function share(lambda) { return lambda > 0 ? pool * (1 - Math.exp(-lambda)) / lambda : pool; }
    var lam = games / TOTAL * mult, lam0 = games / TOTAL;
    return {
      nums: g, probability: 1 / TOTAL,
      popularPct: popularPct, multiplier: mult, patterns: flags,
      expectedOthers: lam, averageOthers: lam0,
      expectedPrize: share(lam), averagePrize: share(lam0),
      poolEstimate: pool, gamesEstimate: games
    };
  }

  var E = {
    N: N, TOTAL: TOTAL, TIER_P: TIER_P, P_GE3: P_GE3,
    validateDraws: validateDraws, rankOf: rankOf, analyze: analyze, generate: generate,
    popularity: popularity, monteCarlo: monteCarlo, randomGame: randomGame, exactSetProbability: exactSetProbability, diagnose: diagnose
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = E;
  else root.LottoEngine = E;
})(this);
