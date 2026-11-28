"""
LOTTO INSIGHT 심층 검증
- 흔히 쓰이는 로또 분석법을 최대한 모아, "그 회차 이전 데이터만" 보고 다음 회차를 맞히게 함 (워크포워드)
- 무작위와 비교하고, 여러 방법을 동시에 시험한 효과(다중비교)까지 보정
실행: python3 analysis/deep_backtest.py
"""
import json, math, sys
import numpy as np
from scipy import stats
from sklearn.linear_model import LogisticRegression
from sklearn.ensemble import HistGradientBoostingClassifier

ALL = json.load(open(sys.argv[1] if len(sys.argv) > 1 else 'public/data/all.json'))
ALL.sort(key=lambda d: d['draw_no'])
T = len(ALL)
X = np.zeros((T, 46), dtype=np.int8)          # X[t, n] = t회차에 n번 출현
for t, d in enumerate(ALL):
    X[t, d['numbers']] = 1
DRAWS = [set(d['numbers']) for d in ALL]
CUM = np.vstack([np.zeros(46, dtype=np.int32), np.cumsum(X, axis=0)])  # CUM[t] = 0..t-1 회차 누적

TEST_FROM = T - 600            # 최근 600회차로 시험
rng = np.random.default_rng(1)
EXP_HIT = 36 / 45
P_GE3 = sum(math.comb(6, k) * math.comb(39, 6 - k) for k in range(3, 7)) / math.comb(45, 6)
SD_HIT = math.sqrt(6 * (6 / 45) * (39 / 45) * (39 / 44))


def top6(score):
    s = np.asarray(score, dtype=float)[1:46] + rng.random(45) * 1e-9   # 동점은 무작위
    return set((np.argsort(-s)[:6] + 1).tolist())


def freq(t, w):
    return CUM[t] - CUM[max(0, t - w)]


def gap(t):
    g = np.full(46, 999)
    for n in range(1, 46):
        idx = np.nonzero(X[:t, n])[0]
        g[n] = t - 1 - idx[-1] if len(idx) else 999
    return g


strategies = {}
for w in [5, 10, 15, 20, 30, 50, 75, 100, 150, 200, 300, 100000]:
    name = '전체' if w == 100000 else f'최근{w}회'
    strategies[f'{name} 많이 나온 번호'] = (lambda w: lambda t: top6(freq(t, w)))(w)
    strategies[f'{name} 적게 나온 번호'] = (lambda w: lambda t: top6(-freq(t, w)))(w)
strategies['오래 안 나온 번호(미출현 간격)'] = lambda t: top6(gap(t))
strategies['최근에 나온 번호(간격 짧음)'] = lambda t: top6(-gap(t))
strategies['지난 회차 번호 그대로(이월수)'] = lambda t: set(ALL[t - 1]['numbers'])
strategies['지난 회차 번호의 이웃수(±1)'] = lambda t: top6([sum((n - 1 in DRAWS[t - 1], n + 1 in DRAWS[t - 1])) for n in range(46)])


def markov(t):  # 지난 회차 번호 i 다음에 j가 나온 조건부 빈도
    prev, nxt = X[:t - 1, 1:], X[1:t, 1:]
    M = prev.T.astype(float) @ nxt  # 45x45
    last = X[t - 1, 1:].astype(float)
    return top6(np.concatenate([[0], last @ M]))
strategies['마르코프 전이(지난 번호→다음 번호)'] = markov


def pair_hot(t):  # 최근 200회 동시출현이 강한 번호
    W = X[max(0, t - 200):t, 1:].astype(float)
    C = W.T @ W; np.fill_diagonal(C, 0)
    return top6(np.concatenate([[0], C.sum(1)]))
strategies['궁합수(동시출현 많은 번호)'] = pair_hot


def position_mode(t):  # 정렬 위치별 최빈값 (예: 첫째 자리에 자주 오는 수)
    picks = set()
    recent = [sorted(d['numbers']) for d in ALL[max(0, t - 100):t]]
    for pos in range(6):
        vals = [r[pos] for r in recent if r[pos] not in picks]
        if vals: picks.add(max(set(vals), key=vals.count))
    while len(picks) < 6: picks.add(int(rng.integers(1, 46)))
    return picks
strategies['자리별 최빈수'] = position_mode


def last_digit(t):  # 최근 50회 많이 나온 끝수 → 그 끝수 번호 중 빈도 높은 것
    f = freq(t, 50); ld = np.zeros(10)
    for n in range(1, 46): ld[n % 10] += f[n]
    return top6([ld[n % 10] * 100 + f[n] if n else 0 for n in range(46)])
strategies['끝수 분석'] = last_digit


def decade(t):
    f = freq(t, 50); dz = np.zeros(5)
    for n in range(1, 46): dz[(n - 1) // 10] += f[n]
    return top6([dz[(n - 1) // 10] * 100 + f[n] if n else 0 for n in range(46)])
strategies['구간(10단위) 분석'] = decade


def bayes_recent(t):  # 베이지안 사후평균: 최근 100회에 가중
    a = 6 / 45 * 300 + freq(t, 100); b = 39 / 45 * 300 + 100 - freq(t, 100)
    return top6(a / (a + b))
strategies['베이지안 사후확률(최근100)'] = bayes_recent


# ---- 머신러닝: 번호별 특징 30여 개, 50회차마다 재학습 (미래 데이터 사용 금지) ----
def feats(t):
    cols = [X[t - k, :] for k in range(1, 11)]                      # 지난 1~10회 출현 여부
    cols += [freq(t, w) / w for w in (5, 10, 20, 30, 50, 100, 200)]  # 구간 빈도
    g = gap(t); cols += [np.minimum(g, 60) / 60]
    cols += [CUM[t] / max(t, 1)]
    prev = X[t - 1, 1:].astype(float)
    nb = np.zeros(46); nb[1:] = [(n - 1 in DRAWS[t - 1]) + (n + 1 in DRAWS[t - 1]) for n in range(1, 46)]
    cols += [nb]
    F = np.stack(cols, 1)[1:]
    num = np.arange(1, 46)
    return np.column_stack([F, num / 45, (num % 2), ((num - 1) // 10) / 4])


START = 200
FE = {t: feats(t) for t in range(START, T)}
models = {}
def ml_strategy(kind):
    def run(t):
        k = (t - TEST_FROM) // 50
        key = (kind, k)
        if key not in models:
            Xtr = np.vstack([FE[s] for s in range(START, TEST_FROM + k * 50)])
            ytr = np.concatenate([X[s, 1:] for s in range(START, TEST_FROM + k * 50)])
            m = LogisticRegression(max_iter=300, C=0.5) if kind == 'lr' else \
                HistGradientBoostingClassifier(max_iter=150, learning_rate=0.05, max_leaf_nodes=15, random_state=0)
            models[key] = m.fit(Xtr, ytr)
        p = models[key].predict_proba(FE[t])[:, 1]
        return top6(np.concatenate([[0], p]))
    return run
strategies['머신러닝: 로지스틱 회귀(35개 특징)'] = ml_strategy('lr')
strategies['머신러닝: 그래디언트 부스팅(35개 특징)'] = ml_strategy('gb')
strategies['[기준] 완전 무작위'] = lambda t: set(rng.choice(np.arange(1, 46), 6, replace=False).tolist())

# ---- 시험 ----
n = T - TEST_FROM
rows = []
for name, f in strategies.items():
    hits = np.array([len(f(t) & DRAWS[t]) for t in range(TEST_FROM, T)])
    mean = hits.mean(); z = (mean - EXP_HIT) / (SD_HIT / math.sqrt(n))
    p = 1 - stats.norm.cdf(z)
    ge3 = (hits >= 3).mean()
    rows.append((name, mean, ge3, (hits >= 4).sum(), z, p))
M = len(rows) - 1
print(f'시험 구간: {ALL[TEST_FROM]["draw_no"]}~{ALL[-1]["draw_no"]}회 ({n}회), 시험한 방법 {M}개')
print(f'무작위 기대값: 평균 {EXP_HIT:.3f}개, 3개 이상 {P_GE3*100:.2f}%')
print(f'{"방법":<34}{"평균적중":>8}{"3개+":>8}{"4개+":>6}{"z":>7}{"보정p":>8}')
for name, mean, ge3, g4, z, p in sorted(rows, key=lambda r: -r[1]):
    print(f'{name:<34}{mean:8.3f}{ge3*100:7.2f}%{g4:6d}{z:7.2f}{min(1, p*M):8.3f}')

# ---- 추첨기 자체의 무작위성 검사 ----
print('\n[추첨 무작위성 검사 - 전체 회차]')
f = CUM[T][1:]; e = T * 6 / 45
chi = ((f - e) ** 2 / e).sum(); print(f'번호별 출현 균등성: 카이제곱 {chi:.1f} (자유도 44), p={1-stats.chi2.cdf(chi,44):.3f}')
h = T // 2; r = np.corrcoef(CUM[h][1:], CUM[T][1:] - CUM[h][1:])[0, 1]
print(f'앞 절반 많이 나온 번호가 뒤 절반에도 많이 나왔나(상관계수): {r:.3f}  (0이면 무관)')
carry = np.array([len(DRAWS[t] & DRAWS[t - 1]) for t in range(1, T)])
print(f'지난 회차와 겹친 번호 수 평균: {carry.mean():.3f} (무작위 기대 {EXP_HIT:.3f})')
sums = np.array([sum(d['numbers']) for d in ALL]); ac = np.corrcoef(sums[:-1], sums[1:])[0, 1]
print(f'번호 합계의 회차 간 상관(자기상관): {ac:.3f}  (0이면 이전 회차가 다음 회차에 영향 없음)')
W = X[:, 1:].astype(float); C = W.T @ W; iu = np.triu_indices(45, 1); pc = C[iu]; pe = T * 30 / (45 * 44)
chi2 = ((pc - pe) ** 2 / pe).sum(); dfp = len(pc) - 1
print(f'번호 쌍 동시출현 균등성: 카이제곱 {chi2:.0f} (자유도 {dfp}), p={1-stats.chi2.cdf(chi2,dfp):.3f}')
