/**
 * calibration-test.mjs — regression test for the composite-hypothesis p-values.
 *
 * The bug this freezes: with the parameters estimated from the same sample, the
 * old asymptotic path was badly mis-calibrated.
 *   · KS / CvM used the SIMPLE-null distributions -> mean p ≈ 0.7~0.9, never
 *     rejected (the plug-in's "接受" was meaningless);
 *   · AD used the composite-NORMAL null for every family -> uniform data hit
 *     ~100% false rejections, gamma ~9%, rayleigh/maxwell ~26~30%;
 *   · χ² used df = bins-1-k, an approximation with visible bias for some
 *     families (beta ~23% false rejections).
 *
 * A correctly calibrated composite test must have, for data generated from the
 * fitted family: mean p ≈ 0.5 and reject rate at α = 0.05 of ≈ 5%.
 *
 * Run: node scripts/calibration-test.mjs [R] [B]
 */
import { analyze } from '../src/engine/analyze.js';
import { mulberry32 } from '../src/engine/special.js';

const R = Math.max(10, Number(process.argv[2]) || 60);
const B = Math.max(19, Number(process.argv[3]) || 99);
const N = 100;
const ALPHA = 0.05;
const TESTS = ['ks', 'ad', 'cvm', 'chi2'];

const rnd = mulberry32(20260101);

function normSample(n) {
  const out = [];
  for (let i = 0; i < n; i += 2) {
    const u1 = Math.max(1e-12, rnd());
    const u2 = rnd();
    const r = Math.sqrt(-2 * Math.log(u1));
    out.push(r * Math.cos(2 * Math.PI * u2));
    if (out.length < n) out.push(r * Math.sin(2 * Math.PI * u2));
  }
  return out;
}
function expSample(n, rate = 1) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(-Math.log(Math.max(1e-12, 1 - rnd())) / rate);
  return out;
}
function uniformSample(n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(rnd());
  return out;
}

/** A correctly calibrated test has mean p ≈ 0.5 and rejects ≈ α. */
function calibrated(name, gen, family) {
  const ps = { ks: [], ad: [], cvm: [], chi2: [] };
  const verdicts = new Set();
  for (let r = 0; r < R; r++) {
    const out = analyze([{ name: 'x', values: gen(N) }], {
      dists: [family],
      tests: TESTS,
      alpha: ALPHA,
      B,
      budgetMs: 0, // fixed B: the regression must not depend on wall time
      mcRefit: true,
      seed: 20260101 + r,
      gridSize: 40,
    });
    const row = out.rows.find((x) => x.distId === family);
    if (!row || row.na) throw new Error(`${name}: no fitted row for ${family}`);
    if (!row.calibration || row.calibration.method !== 'mc' || row.calibration.refit !== true) {
      throw new Error(`${name}: row.calibration not mc+refit: ${JSON.stringify(row.calibration)}`);
    }
    verdicts.add(row.verdict);
    for (const t of TESTS) {
      const res = row.tests[t];
      if (!res) throw new Error(`${name}: missing test ${t}`);
      if (res.method !== 'mc' || res.calibrated !== true) {
        throw new Error(`${name}/${t}: expected calibrated MC, got ${res.method}/${res.calibrated}`);
      }
      if (!Number.isFinite(res.p) || res.p < 0 || res.p > 1) throw new Error(`${name}/${t}: p out of range`);
      ps[t].push(res.p);
    }
  }
  return { ps, verdicts };
}

const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
const failures = [];
function report(name, ps) {
  const line = [name.padEnd(30)];
  for (const t of TESTS) {
    const arr = ps[t];
    const m = mean(arr);
    const rej = arr.filter((p) => p < ALPHA).length / arr.length;
    const okMean = m >= 0.32 && m <= 0.68;
    const okRej = rej <= 0.22;
    if (!okMean) failures.push(`${name}/${t}: mean p ${m.toFixed(3)} outside [0.32, 0.68]`);
    if (!okRej) failures.push(`${name}/${t}: reject rate ${(rej * 100).toFixed(1)}% > 22%`);
    line.push(`${t} ${m.toFixed(3)}/${(rej * 100).toFixed(0)}%${okMean && okRej ? '' : ' ✗'}`);
  }
  console.log(line.join(' | '));
}

console.log(`calibration regression: n=${N}, R=${R}, B=${B}, alpha=${ALPHA}, mcRefit=true, budgetMs=0`);
console.log(`(a calibrated composite test: mean p ~ 0.500, reject rate ~ 5%)`);
console.log('');
console.log('scenario                       | ' + TESTS.map((t) => `${t} mean p/rej`).join(' | '));

const cases = [
  ['N(0,1) -> normal', normSample, 'normal'],
  ['Exp(1) -> gamma', expSample, 'gamma'],
  ['Exp(1) -> weibull', expSample, 'weibull'],
  ['U(0,1) -> uniform', uniformSample, 'uniform'],
];

const t0 = performance.now();
for (const [label, gen, family] of cases) {
  const { ps, verdicts } = calibrated(label, gen, family);
  report(label, ps);
  for (const v of verdicts) {
    if (v === '接受') failures.push(`${label}: verdict "接受" must never appear`);
  }
}
console.log(`\n${cases.length} scenarios x ${R} replicates x B=${B} in ${((performance.now() - t0) / 1000).toFixed(1)} s`);

if (failures.length) {
  console.error('\nFAIL — ' + failures.length + ' calibration failure(s):');
  for (const f of failures) console.error('  · ' + f);
  process.exit(1);
}
console.log('PASS — calibrated composite p-values (mean p ≈ 0.5, reject rate ≈ α)');
