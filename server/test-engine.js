// 엔진 자가 검사: node server/test-engine.js
const E = require('../public/js/engine.js');
const all = require('../public/data/all.json');
const a = E.analyze(all);
let fail = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };
ok(a.missing.length === 0 && a.issues.length === 0, `데이터 검증 (${a.draws.length}회)`);
for (let t = 0; t < 30; t++) {
  const g = E.generate(a, { monteCarlo: false }).games;
  const keys = new Set(g.map((x) => x.join()));
  if (g.length !== 5 || keys.size !== 5 || g.some((x) => x.length !== 6 || new Set(x).size !== 6 || x.some((n) => n < 1 || n > 45))) { ok(false, '생성 결과 형식'); break; }
}
ok(true, '30회 생성 형식 검사');
ok(E.rankOf([1, 2, 3, 4, 5, 6], [1, 2, 3, 4, 5, 6], 7).rank === 1, '1등 판정');
ok(E.rankOf([1, 2, 3, 4, 5, 7], [1, 2, 3, 4, 5, 6], 7).rank === 2, '2등 판정');
ok(E.rankOf([1, 2, 3, 4, 5, 8], [1, 2, 3, 4, 5, 6], 7).rank === 3, '3등 판정');
ok(E.rankOf([1, 2, 3, 4, 9, 8], [1, 2, 3, 4, 5, 6], 7).rank === 4, '4등 판정');
ok(E.rankOf([1, 2, 3, 10, 9, 8], [1, 2, 3, 4, 5, 6], 7).rank === 5, '5등 판정');
ok(E.rankOf([1, 2, 7, 10, 9, 8], [1, 2, 3, 4, 5, 6], 7).rank === 0, '미당첨 판정 (보너스는 2등에만)');
console.log('ML 검증 통과:', a.ml.passed, '| 백테스트 통과 전략:', Object.entries(a.backtest.strategies).filter(([, v]) => v.passed).map(([k]) => k));
process.exit(fail ? 1 : 0);
