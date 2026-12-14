/**
 * moments.js — closed-form mean and standard deviation of the fitted families.
 *
 * `analyze()` reports, for every fitted family, the mean / sd implied by the
 * FITTED distribution (`row.mean` / `row.sd`). Doing that by numerical
 * quantile integration alone is fragile: Q(u) blows up near u = 0/1 for skewed
 * or heavy-tailed families, and a coarse u-grid gets the tail weight wrong (for
 * a lognormal with σ = 1 the old Simpson grid over-estimated the sd by ~77%).
 *
 * This module supplies the analytic moments for every family that has them;
 * `analyze()` falls back to the numeric integration in `stats.js`
 * (`quantileMoments`) only for families not covered here. A family whose
 * moments do not exist (Cauchy) — or whose parameters make them undefined
 * (e.g. GEV with ξ ≥ 1, log-logistic with c ≤ 2) — returns `null`, which the
 * caller reports as `null` instead of an absurd number.
 *
 * Parameter order matches `DISTS` in `distributions.js`; the conventions were
 * verified against the numeric quantile integration of the same family (see
 * `scripts/moments-test.mjs`).
 */

import { EULER_GAMMA, lgamma } from './special.js';

const PI = Math.PI;
const SQRT_PI = Math.sqrt(PI);

/** Γ(x) for x > 0. */
function gammaOf(x) {
  return Math.exp(lgamma(x));
}

/** B(a, b) = Γ(a)Γ(b)/Γ(a+b). */
function betaFn(a, b) {
  return Math.exp(lgamma(a) + lgamma(b) - lgamma(a + b));
}

/** Finite check for a parameter. */
function fin(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/** Positive check for a parameter. */
function pos(v) {
  return fin(v) && v > 0;
}

/** Build a result, rejecting non-finite / negative-variance output. */
function out(mean, sd) {
  if (!Number.isFinite(mean) || !Number.isFinite(sd) || !(sd >= 0)) return null;
  return { mean, sd };
}

/**
 * Analytic mean / sd of one fitted family, or `null` when the family has no
 * closed form here or its moments are undefined for these parameters.
 *
 * @param {string} id family id (`DISTS[i].id`)
 * @param {object} p parameter object (`DISTS[i].paramNames` keys)
 * @returns {{mean:number, sd:number}|null}
 */
export function analyticMoments(id, p) {
  if (!p || typeof p !== 'object') return null;

  switch (id) {
    case 'normal': {
      if (!fin(p.mu) || !pos(p.sigma)) return null;
      return out(p.mu, p.sigma);
    }

    case 'logistic': {
      if (!fin(p.mu) || !pos(p.s)) return null;
      return out(p.mu, (PI * p.s) / Math.sqrt(3));
    }

    case 'laplace': {
      if (!fin(p.mu) || !pos(p.b)) return null;
      return out(p.mu, Math.SQRT2 * p.b);
    }

    case 'cauchy':
      // Mean and variance do not exist for any parameters.
      return null;

    case 'uniform': {
      if (!fin(p.a) || !fin(p.b) || !(p.b > p.a)) return null;
      return out((p.a + p.b) / 2, (p.b - p.a) / Math.sqrt(12));
    }

    case 'lognormal': {
      if (!fin(p.mu) || !pos(p.sigma)) return null;
      const s2 = p.sigma * p.sigma;
      const mean = Math.exp(p.mu + s2 / 2);
      const variance = Math.expm1(s2) * Math.exp(2 * p.mu + s2);
      return out(mean, Math.sqrt(variance));
    }

    case 'gamma': {
      if (!pos(p.alpha) || !pos(p.beta)) return null;
      return out(p.alpha * p.beta, p.beta * Math.sqrt(p.alpha));
    }

    case 'weibull': {
      if (!pos(p.k) || !pos(p.lambda)) return null;
      const g1 = gammaOf(1 + 1 / p.k);
      const g2 = gammaOf(1 + 2 / p.k);
      const variance = p.lambda * p.lambda * (g2 - g1 * g1);
      return out(p.lambda * g1, variance > 0 ? Math.sqrt(variance) : NaN);
    }

    case 'exponential': {
      // `lambda` is the scale (= the mean), see `distributions.js`.
      if (!pos(p.lambda)) return null;
      return out(p.lambda, p.lambda);
    }

    case 'rayleigh': {
      if (!pos(p.sigma)) return null;
      return out(p.sigma * Math.sqrt(PI / 2), p.sigma * Math.sqrt(2 - PI / 2));
    }

    case 'invgauss': {
      if (!pos(p.mu) || !pos(p.lambda)) return null;
      return out(p.mu, Math.sqrt((p.mu * p.mu * p.mu) / p.lambda));
    }

    case 'loglogistic': {
      // F(x) = 1/(1+(x/λ)^(-c)); moments finite only for c > 1 (mean) / c > 2 (var).
      if (!pos(p.c) || !pos(p.lambda)) return null;
      const piOverC = PI / p.c;
      if (!(p.c > 1)) return null;
      const mean = (p.lambda * PI) / (p.c * Math.sin(piOverC));
      if (!(p.c > 2)) return null;
      const second = (2 * PI) / (p.c * Math.sin(2 * piOverC));
      const variance = p.lambda * p.lambda * (second - (PI * PI) / (p.c * p.c * Math.sin(piOverC) ** 2));
      return out(mean, variance > 0 ? Math.sqrt(variance) : NaN);
    }

    case 'lomax': {
      // Pareto II: F(x) = 1-(1+x/λ)^(-α); mean finite α > 1, var finite α > 2.
      if (!pos(p.alpha) || !pos(p.lambda)) return null;
      if (!(p.alpha > 1)) return null;
      const mean = p.lambda / (p.alpha - 1);
      if (!(p.alpha > 2)) return null;
      const variance = (p.lambda * p.lambda * p.alpha) / ((p.alpha - 1) ** 2 * (p.alpha - 2));
      return out(mean, Math.sqrt(variance));
    }

    case 'burr': {
      // Burr XII: F(x) = 1-(1+(x/λ)^c)^(-k); mean needs c·k > 1, var c·k > 2.
      if (!pos(p.c) || !pos(p.k) || !pos(p.lambda)) return null;
      const invC = 1 / p.c;
      if (!(p.c * p.k > 1)) return null;
      const mean = p.lambda * p.k * betaFn(p.k - invC, 1 + invC);
      if (!(p.c * p.k > 2)) return null;
      const ex2 = p.lambda * p.lambda * p.k * betaFn(p.k - 2 * invC, 1 + 2 * invC);
      const variance = ex2 - mean * mean;
      return out(mean, variance > 0 ? Math.sqrt(variance) : NaN);
    }

    case 'fatiguelife': {
      // Birnbaum–Saunders: mean = β(1+c²/2), var = β²c²(1+5c²/4).
      if (!pos(p.beta) || !pos(p.c)) return null;
      const c2 = p.c * p.c;
      return out(p.beta * (1 + c2 / 2), p.beta * p.c * Math.sqrt(1 + (5 * c2) / 4));
    }

    case 'nakagami': {
      if (!pos(p.nu) || !pos(p.omega)) return null;
      const ratio = Math.exp(lgamma(p.nu + 0.5) - lgamma(p.nu));
      const mean = ratio * Math.sqrt(p.omega / p.nu);
      const variance = p.omega * (1 - (ratio * ratio) / p.nu);
      return out(mean, variance > 0 ? Math.sqrt(variance) : NaN);
    }

    case 'maxwell': {
      if (!pos(p.a)) return null;
      return out(2 * p.a * Math.sqrt(2 / PI), p.a * Math.sqrt(3 - 8 / PI));
    }

    case 'chi2': {
      if (!pos(p.df)) return null;
      return out(p.df, Math.sqrt(2 * p.df));
    }

    case 'halfnormal': {
      if (!pos(p.sigma)) return null;
      return out(p.sigma * Math.sqrt(2 / PI), p.sigma * Math.sqrt(1 - 2 / PI));
    }

    case 'beta': {
      // loc / scale map [0,1] onto [loc, loc+scale].
      if (!pos(p.a) || !pos(p.b) || !pos(p.scale) || !fin(p.loc)) return null;
      const s = p.a + p.b;
      const mean = p.loc + (p.scale * p.a) / s;
      const variance = (p.scale * p.scale * p.a * p.b) / (s * s * (s + 1));
      return out(mean, Math.sqrt(variance));
    }

    case 'gumbel': {
      // `beta` = location, `alpha` = scale.
      if (!fin(p.beta) || !pos(p.alpha)) return null;
      return out(p.beta + EULER_GAMMA * p.alpha, (PI * p.alpha) / Math.sqrt(6));
    }

    case 'gev': {
      // ξ is the shape; ξ ≥ 1 has no mean, ξ ≥ 1/2 no variance.
      if (!fin(p.mu) || !pos(p.sigma) || !fin(p.xi)) return null;
      const xi = Math.abs(p.xi) < 1e-7 ? 0 : p.xi;
      if (xi === 0) {
        return out(p.mu + EULER_GAMMA * p.sigma, (PI * p.sigma) / Math.sqrt(6));
      }
      if (!(xi < 1)) return null;
      const g1 = gammaOf(1 - xi);
      const mean = p.mu + (p.sigma * (g1 - 1)) / xi;
      if (!(xi < 0.5)) return null;
      const g2 = gammaOf(1 - 2 * xi);
      const variance = (p.sigma * p.sigma * (g2 - g1 * g1)) / (xi * xi);
      return out(mean, variance > 0 ? Math.sqrt(variance) : NaN);
    }

    case 'gpd': {
      // Generalized Pareto above threshold mu; ξ ≥ 1 has no mean, ξ ≥ 1/2 no variance.
      if (!fin(p.mu) || !pos(p.sigma) || !fin(p.xi)) return null;
      const xi = Math.abs(p.xi) < 1e-7 ? 0 : p.xi;
      if (!(xi < 1)) return null;
      const mean = p.mu + p.sigma / (1 - xi);
      if (!(xi < 0.5)) return null;
      const variance = (p.sigma * p.sigma) / ((1 - xi) ** 2 * (1 - 2 * xi));
      return out(mean, Math.sqrt(variance));
    }

    default:
      return null;
  }
}

/** Ids covered by `analyticMoments` (all families with closed-form moments). */
export const ANALYTIC_MOMENT_IDS = Object.freeze([
  'normal',
  'logistic',
  'laplace',
  'uniform',
  'lognormal',
  'gamma',
  'weibull',
  'exponential',
  'rayleigh',
  'invgauss',
  'loglogistic',
  'lomax',
  'burr',
  'fatiguelife',
  'nakagami',
  'maxwell',
  'chi2',
  'halfnormal',
  'beta',
  'gumbel',
  'gev',
  'gpd',
]);

export { SQRT_PI };
