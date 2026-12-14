/**
 * dsh-distfit fitted-moment self-test
 *
 *   node scripts/moments-test.mjs
 *
 * 1  analyticMoments() matches scipy reference values (rel. 1e-12).
 * 2  analyticMoments() agrees with the numeric quantile integration in
 *    stats.js (the generic fallback for families without a closed form).
 * 3  Families whose moments do not exist (Cauchy, GEV ξ ≥ 1, …) return null.
 * 4  analyze() reports the analytic fitted moments (and null where undefined).
 * 5  ks/ad/cvm/chi² statistics and tests do not depend on input order.
 *
 * Only imports engine modules; no dependencies.
 */
import assert from 'node:assert/strict'

import { DISTS, getDist } from '../src/engine/distributions.js'
import { analyticMoments, ANALYTIC_MOMENT_IDS } from '../src/engine/moments.js'
import { quantileMoments } from '../src/engine/stats.js'
import { ksStatistic, adStatistic, cvmStatistic, chi2Test, ksTest } from '../src/engine/tests.js'
import { analyze } from '../src/engine/analyze.js'
import { normCdf, mulberry32 } from '../src/engine/special.js'

let failures = 0
const fail = (where, msg) => {
  failures += 1
  if (failures <= 40) console.log(`  FAIL  [${where}] ${msg}`)
}
const nearly = (actual, expected, rel, where) => {
  const scale = Math.max(1e-300, Math.abs(expected))
  const diff = Math.abs(actual - expected) / scale
  if (!(diff <= rel)) fail(where, `got ${actual}, expected ${expected}, rel ${diff.toExponential(2)} > ${rel}`)
}

/* ================================================================== *
 * 1. Reference moments — computed independently with scipy 1.17.1
 *    (stats.norm/lognorm/gamma/weibull_min/… .mean() / .std()).
 * ================================================================== */

const REF = [
  ['normal', { mu: 1.5, sigma: 0.8 }, 1.5, 0.8],
  ['logistic', { mu: -0.5, s: 1.3 }, -0.5, 2.3579391735044832],
  ['laplace', { mu: 2, b: 1.1 }, 2, 1.5556349186104046],
  ['uniform', { a: -1, b: 4 }, 1.5, 1.4433756729740643],
  ['lognormal', { mu: -0.3, sigma: 0.9 }, 1.1107106103557054, 1.2407726238145147],
  ['lognormal', { mu: 0.4, sigma: 1.6 }, 5.365555971121976, 18.537058099842596],
  ['gamma', { alpha: 2.5, beta: 1.7 }, 4.25, 2.6879360111431225],
  ['weibull', { k: 1.6, lambda: 2.2 }, 1.9724634161245158, 1.2621897869322356],
  ['weibull', { k: 0.8, lambda: 1.4 }, 1.5862043348470847, 1.9994308465636137],
  ['exponential', { lambda: 3.4 }, 3.4, 3.4],
  ['rayleigh', { sigma: 1.9 }, 2.3812968608994503, 1.2447591173678638],
  ['invgauss', { mu: 2.1, lambda: 3.3 }, 2.1, 1.6752204739566783],
  ['loglogistic', { c: 3.2, lambda: 1.4 }, 1.6530330941853075, 1.1970860185619312],
  ['lomax', { alpha: 3.5, lambda: 2 }, 0.8, 1.2220201853215573],
  ['burr', { c: 2.5, k: 1.8, lambda: 1.2 }, 1.014280608761215, 0.641275952060405],
  ['fatiguelife', { beta: 2.4, c: 0.7 }, 2.988, 2.1333354166656493],
  ['nakagami', { nu: 1.7, omega: 2.9 }, 1.5837515117053351, 0.6258842937564941],
  ['maxwell', { a: 1.3 }, 2.0744998580874503, 0.8754714951357068],
  ['chi2', { df: 4.5 }, 4.5, 3],
  ['halfnormal', { sigma: 2.2 }, 1.755346033766304, 1.3261826049759913],
  ['beta', { a: 2.2, b: 3.4, loc: -1, scale: 3 }, 0.17857142857142883, 0.570311407952547],
  ['gumbel', { beta: 0.7, alpha: 1.4 }, 1.508101930862146, 1.7955697622266098],
  ['gev', { xi: 0.2, mu: 1, sigma: 0.9 }, 1.7390337117638648, 1.6458033921040778],
  ['gev', { xi: -0.3, mu: 0.2, sigma: 1.1 }, 0.5759407802103171, 1.0880903519298375],
  ['gpd', { xi: 0.25, mu: 0.5, sigma: 1.3 }, 2.2333333333333334, 2.4513035081133645],
]

for (const [id, p, mean, sd] of REF) {
  const m = analyticMoments(id, p)
  if (!m) {
    fail(`ref ${id}`, 'returned null')
    continue
  }
  nearly(m.mean, mean, 1e-12, `ref ${id} mean`)
  nearly(m.sd, sd, 1e-12, `ref ${id} sd`)
}

// Every family with a closed form is listed; Cauchy intentionally is not.
if (ANALYTIC_MOMENT_IDS.length !== DISTS.length - 1) {
  fail('registry', `ANALYTIC_MOMENT_IDS has ${ANALYTIC_MOMENT_IDS.length} ids for ${DISTS.length} families`)
}
for (const dist of DISTS) {
  if (dist.id === 'cauchy') continue
  if (!ANALYTIC_MOMENT_IDS.includes(dist.id)) fail('registry', `${dist.id} missing from ANALYTIC_MOMENT_IDS`)
}

/* ================================================================== *
 * 2. Closed form vs numeric quantile integration (independent paths).
 *    The numeric path is the fallback for families without a closed form;
 *    it must agree with the closed form where both exist.
 * ================================================================== */

const NUMERIC_CASES = [
  ['normal', { mu: 1.5, sigma: 0.8 }],
  ['logistic', { mu: -0.5, s: 1.3 }],
  ['laplace', { mu: 2, b: 1.1 }],
  ['uniform', { a: -1, b: 4 }],
  ['lognormal', { mu: -0.3, sigma: 0.9 }],
  ['lognormal', { mu: 0.4, sigma: 1.6 }],
  ['gamma', { alpha: 2.5, beta: 1.7 }],
  ['weibull', { k: 1.6, lambda: 2.2 }],
  ['exponential', { lambda: 3.4 }],
  ['rayleigh', { sigma: 1.9 }],
  ['invgauss', { mu: 2.1, lambda: 3.3 }],
  ['loglogistic', { c: 3.2, lambda: 1.4 }],
  ['lomax', { alpha: 3.5, lambda: 2 }],
  ['burr', { c: 2.5, k: 1.8, lambda: 1.2 }],
  ['fatiguelife', { beta: 2.4, c: 0.7 }],
  ['nakagami', { nu: 1.7, omega: 2.9 }],
  ['maxwell', { a: 1.3 }],
  ['chi2', { df: 4.5 }],
  ['beta', { a: 2.2, b: 3.4, loc: -1, scale: 3 }],
  ['gumbel', { beta: 0.7, alpha: 1.4 }],
  ['gev', { xi: 0.2, mu: 1, sigma: 0.9 }],
  ['gpd', { xi: 0.25, mu: 0.5, sigma: 1.3 }],
]

for (const [id, p] of NUMERIC_CASES) {
  const dist = getDist(id)
  const analytic = analyticMoments(id, p)
  const numeric = quantileMoments((u) => dist.quantile(u, p), 8193, 16)
  if (!analytic) {
    fail(`numeric ${id}`, 'no analytic moments')
    continue
  }
  // Heavy-tailed families lose a little tail weight in the finite z-window.
  nearly(numeric.mean, analytic.mean, 2e-5, `numeric ${id} mean`)
  nearly(numeric.sd, analytic.sd, 2e-5, `numeric ${id} sd`)
}

/* ================================================================== *
 * 3. Undefined moments must be null, not an absurd number.
 * ================================================================== */

for (const [id, p] of [
  ['cauchy', { x0: 0, gamma: 1 }],
  ['gev', { xi: 1.2, mu: 0, sigma: 1 }],
  ['lomax', { alpha: 0.9, lambda: 1 }],
  ['loglogistic', { c: 1.4, lambda: 1 }],
  ['burr', { c: 1, k: 0.9, lambda: 1 }],
]) {
  assert.equal(analyticMoments(id, p), null, `${id} moments should be undefined`)
}
assert.equal(analyticMoments('no-such-family', {}), null)

/* ================================================================== *
 * 4. analyze() reports the analytic fitted moments.
 * ================================================================== */

// The user's 500-observation live-load column (ID,Load) fitted as lognormal:
// scipy MLE gives mu = -1.2573750460109094, sigma = 0.6072668747691415.
const LIVE = analyticMoments('lognormal', { mu: -1.2573750460109094, sigma: 0.6072668747691415 })
nearly(LIVE.mean, 0.3419849607112429, 1e-12, 'live lognormal mean')
nearly(LIVE.sd, 0.22837821644421863, 1e-12, 'live lognormal sd')

const rand = mulberry32(20260101)
const sample = new Array(150)
for (let i = 0; i < sample.length; i++) {
  sample[i] = Math.exp(0.3 + 0.6 * (Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand())))
}
const result = analyze([{ name: 'x', values: sample }], { dists: ['lognormal', 'cauchy', 'normal'], tests: ['ks'], B: 0, seed: 20260101 })
for (const row of result.rows) {
  const expected = analyticMoments(row.distId, row.params)
  if (!expected) {
    assert.equal(row.mean, null, `${row.distId} mean should be null`)
    assert.equal(row.sd, null, `${row.distId} sd should be null`)
    continue
  }
  assert.ok(Number.isFinite(row.mean), `${row.distId} mean not reported`)
  nearly(row.mean, expected.mean, 1e-12, `analyze ${row.distId} mean`)
  nearly(row.sd, expected.sd, 1e-12, `analyze ${row.distId} sd`)
}

/* ================================================================== *
 * 5. Statistic functions / tests must not depend on input order.
 * ================================================================== */

const orderSample = sample.slice()
const shuffled = sample.slice()
for (let i = shuffled.length - 1; i > 0; i--) {
  const j = Math.floor(rand() * (i + 1))
  const t = shuffled[i]
  shuffled[i] = shuffled[j]
  shuffled[j] = t
}
// make sure the shuffle actually changed the order
assert.notDeepEqual(shuffled, orderSample, 'shuffle was a no-op')

const sorted = orderSample.slice().sort((a, b) => a - b)
const m = 0.3
const s = 0.6
const cdfFn = (x) => normCdf((x - m) / s)
const ksBase = ksStatistic(sorted, cdfFn)
const ksShuffled = ksStatistic(shuffled, cdfFn)
const adBase = adStatistic(sorted, cdfFn)
const adShuffled = adStatistic(shuffled, cdfFn)
const cvmBase = cvmStatistic(sorted, cdfFn)
const cvmShuffled = cvmStatistic(shuffled, cdfFn)
nearly(ksShuffled, ksBase, 1e-12, 'ksStatistic order')
nearly(adShuffled, adBase, 1e-12, 'adStatistic order')
nearly(cvmShuffled, cvmBase, 1e-12, 'cvmStatistic order')

const ksResA = ksTest(sorted, cdfFn, { k: 2, alpha: 0.05, B: 0, seed: 7 })
const ksResB = ksTest(shuffled, cdfFn, { k: 2, alpha: 0.05, B: 0, seed: 7 })
nearly(ksResB.stat, ksResA.stat, 1e-12, 'ksTest order: stat')
nearly(ksResB.p, ksResA.p, 1e-12, 'ksTest order: p')

const chiBase = chi2Test(sorted, cdfFn, { k: 2, alpha: 0.05, B: 0 })
const chiShuffled = chi2Test(shuffled, cdfFn, { k: 2, alpha: 0.05, B: 0 })
nearly(chiShuffled.stat, chiBase.stat, 1e-12, 'chi2Test order: stat')
nearly(chiShuffled.p, chiBase.p, 1e-12, 'chi2Test order: p')

/* ================================================================== *
 * 6. lognormal logpdf distinguishes an undefined abscissa (NaN) from a
 *    zero-density one (x ≤ 0), which used to both come back as -Infinity.
 * ================================================================== */

const lognormal = getDist('lognormal')
assert.ok(Number.isNaN(lognormal.logpdf(NaN, { mu: 0, sigma: 1 })), 'logpdf(NaN) must be NaN')
assert.equal(lognormal.logpdf(-1, { mu: 0, sigma: 1 }), -Infinity, 'logpdf(x<0) must be -Infinity')
assert.equal(lognormal.logpdf(0, { mu: 0, sigma: 1 }), -Infinity, 'logpdf(0) must be -Infinity')
assert.ok(Number.isNaN(lognormal.logpdf(1, { mu: 0, sigma: 0 })), 'logpdf with sigma=0 must be NaN')
nearly(lognormal.logpdf(1.5, { mu: 0, sigma: 1 }), -Math.log(1.5) - 0.5 * Math.log(2 * Math.PI) - 0.5 * Math.log(1.5) ** 2, 1e-12, 'logpdf(1.5)')

/* ================================================================== */

if (failures) {
  console.log(`\nFAIL — ${failures} check(s) failed`)
  process.exit(1)
}
console.log(`PASS — fitted moments (${REF.length} scipy refs, ${NUMERIC_CASES.length} numeric cross-checks,`)
console.log('        undefined-moment cases, analyze() rows, order-insensitive tests)')
