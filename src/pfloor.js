import { CanonicalError } from './canonical.js';

/**
 * PiRC1 — Transparency Layer: Dynamic p_floor & x·y=k invariant tracking.
 *
 * Implements the ideas endorsed in the PiRC1 review:
 *  - "Dynamic p_floor Calculation: real-time calculation of the
 *    theoretical lower bound based on current circulating supply."
 *  - "Track the x·y=k invariant: monitoring the pool's health to
 *    ensure that p_floor remains mathematically intact."
 *
 * All functions are pure and side-effect free. Callers are responsible
 * for sourcing inputs from verifiable feeds. Nothing here prices, values
 * or endorses any asset: this is descriptive AMM mathematics only.
 *
 * Two numeric profiles:
 *   - Floating-point functions (`dynamicFloorPrice`, `invariantReport`,
 *     `floorIntact`) — convenient for display and previews. NOT for
 *     settlement: binary floating point cannot represent base units exactly.
 *   - Fixed-point functions (`dynamicFloorPriceExact`,
 *     `invariantReportExact`, `floorIntactExact`) — BigInt integer math
 *     over caller-supplied base units, with prices scaled by 10^18.
 *     Use these in production paths.
 */

function assertPositiveFinite(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive finite number`);
  }
}

function assertNonNegativeFinite(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative finite number`);
  }
}

/**
 * Spot price of a constant-product pool.
 *
 *   spot = Q / R        (quote units per token)
 */
export function spotPrice(tokenReserve, quoteReserve) {
  assertPositiveFinite(tokenReserve, 'tokenReserve');
  assertPositiveFinite(quoteReserve, 'quoteReserve');
  return quoteReserve / tokenReserve;
}

/**
 * Dynamic theoretical floor price.
 *
 * If the entire circulating supply S were sold into the pool, the
 * marginal price after the last token lands is:
 *
 *   p_floor = (R · Q) / (R + S)²
 *
 * This is the worst-case mathematical lower bound implied by the
 * pool alone. It is dynamic: it moves with R, Q and S in real time.
 *
 * Returns both the marginal floor and the average realized price of
 * the hypothetical full dump:
 *
 *   avg = (Q − Q′) / S ,  where Q′ = k / (R + S)
 */
export function dynamicFloorPrice({ tokenReserve, quoteReserve, circulatingSupply }) {
  assertPositiveFinite(tokenReserve, 'tokenReserve');
  assertPositiveFinite(quoteReserve, 'quoteReserve');
  assertNonNegativeFinite(circulatingSupply, 'circulatingSupply');

  const k = tokenReserve * quoteReserve;

  if (circulatingSupply === 0) {
    return {
      invariant_k: k,
      spot_price: quoteReserve / tokenReserve,
      p_floor_marginal: quoteReserve / tokenReserve,
      p_floor_average_realized: quoteReserve / tokenReserve,
      floor_to_spot_ratio: 1,
      max_dumpable_share_of_pool: 0,
      formula: 'p_floor = (R·Q) / (R+S)²'
    };
  }

  const rNew = tokenReserve + circulatingSupply;
  const qNew = k / rNew;

  const pFloorMarginal = qNew / rNew;
  const avgRealized = (quoteReserve - qNew) / circulatingSupply;
  const spot = quoteReserve / tokenReserve;

  return {
    invariant_k: k,
    spot_price: spot,
    p_floor_marginal: pFloorMarginal,
    p_floor_average_realized: avgRealized,
    floor_to_spot_ratio: pFloorMarginal / spot,
    max_dumpable_share_of_pool: circulatingSupply / rNew,
    formula: 'p_floor = (R·Q) / (R+S)²'
  };
}

/**
 * x·y=k invariant health report over time-ordered snapshots.
 *
 * Each snapshot: { t: unix_ms, token_reserve, quote_reserve }.
 * The invariant may grow (compounded fees retained in-band) but any
 * decrease beyond `toleranceBps` basis points is flagged as an
 * extraction event, because a shrinking k mechanically lowers every
 * future p_floor.
 */
export function invariantReport(snapshots, { toleranceBps = 0 } = {}) {
  if (!Array.isArray(snapshots) || snapshots.length < 2) {
    throw new TypeError('snapshots must be an array of at least two entries');
  }

  for (const s of snapshots) {
    if (!Number.isSafeInteger(s.t)) {
      throw new TypeError('snapshot.t must be a unix-ms integer');
    }
    assertPositiveFinite(s.token_reserve, 'token_reserve');
    assertPositiveFinite(s.quote_reserve, 'quote_reserve');
  }

  const ordered = [...snapshots].sort((a, b) => a.t - b.t);
  const tolerance = toleranceBps / 10_000;

  const series = [];
  let violations = 0;
  let peakK = -Infinity;
  let maxDrawdownPct = 0;

  for (const s of ordered) {
    const k = s.token_reserve * s.quote_reserve;
    series.push({ t: s.t, k });
    if (k > peakK) peakK = k;

    const drawdownPct = ((peakK - k) / peakK) * 100;
    if (drawdownPct > maxDrawdownPct) maxDrawdownPct = drawdownPct;
  }

  for (let i = 1; i < series.length; i += 1) {
    const prev = series[i - 1].k;
    const curr = series[i].k;
    if (curr < prev * (1 - tolerance)) {
      violations += 1;
      series[i].extraction_detected = true;
    }
  }

  return {
    snapshot_count: series.length,
    invariant_series: series,
    current_k: series[series.length - 1].k,
    peak_k: peakK,
    max_drawdown_pct: Number(maxDrawdownPct.toFixed(6)),
    extraction_events: violations,
    healthy: violations === 0,
    rule: 'k may grow with retained fees; any decrease beyond tolerance flags liquidity extraction'
  };
}

/**
 * Floor-integrity check: does a candidate reserve change keep the
 * promised floor intact? Used by dashboards to answer "is p_floor
 * mathematically intact?" in real time.
 */
export function floorIntact({ before, after, minRatio = 0 }) {
  try {
    const b = dynamicFloorPrice(before);
    const a = dynamicFloorPrice(after);

    const ratioDelta = a.floor_to_spot_ratio - b.floor_to_spot_ratio;
    const floorGrewOrHeld = ratioDelta >= -Number.EPSILON;

    return {
      intact: floorGrewOrHeld && a.floor_to_spot_ratio >= minRatio,
      before_ratio: b.floor_to_spot_ratio,
      after_ratio: a.floor_to_spot_ratio,
      ratio_delta: ratioDelta
    };
  } catch (err) {
    if (err instanceof TypeError) throw err;
    throw new CanonicalError('floor integrity check failed');
  }
}

// ---------- Fixed-point (production) profile ----------
//
// Inputs are BigInt values in integer base units (for example token and
// Pi minor units). Prices and ratios are BigInt values scaled by `scale`
// (default 10^18). Every division truncates toward zero; no floating
// point value is ever created, so results are identical on every platform.

export const FP_SCALE = 10n ** 18n;

function assertBigIntPositive(value, name) {
  if (typeof value !== 'bigint' || value <= 0n) {
    throw new TypeError(`${name} must be a positive bigint`);
  }
}

function assertBigIntNonNegative(value, name) {
  if (typeof value !== 'bigint' || value < 0n) {
    throw new TypeError(`${name} must be a non-negative bigint`);
  }
}

function scaledDiv(numerator, denominator, scale) {
  return (numerator * scale) / denominator;
}

/**
 * Exact dynamic floor price in fixed-point integer math.
 *
 *   p_floor = (R * Q) / (R + S)^2
 *   avg     = Q / (R + S)
 *   ratio   = R^2 / (R + S)^2
 *
 * All outputs are BigInt scaled by `scale`.
 */
export function dynamicFloorPriceExact(
  { tokenReserve, quoteReserve, circulatingSupply },
  { scale = FP_SCALE } = {}
) {
  if (typeof scale !== 'bigint' || scale <= 0n) {
    throw new TypeError('scale must be a positive bigint');
  }
  assertBigIntPositive(tokenReserve, 'tokenReserve');
  assertBigIntPositive(quoteReserve, 'quoteReserve');
  assertBigIntNonNegative(circulatingSupply, 'circulatingSupply');

  const R = tokenReserve;
  const Q = quoteReserve;
  const S = circulatingSupply;
  const k = R * Q;
  const spot = scaledDiv(Q, R, scale);

  if (S === 0n) {
    return {
      scale,
      invariant_k: k,
      spot_price: spot,
      p_floor_marginal: spot,
      p_floor_average_realized: spot,
      floor_to_spot_ratio: scale,
      max_dumpable_share_of_pool: 0n,
      formula: 'p_floor = (R*Q) / (R+S)^2'
    };
  }

  const rNew = R + S;

  return {
    scale,
    invariant_k: k,
    spot_price: spot,
    p_floor_marginal: scaledDiv(k, rNew * rNew, scale),
    p_floor_average_realized: scaledDiv(Q, rNew, scale),
    floor_to_spot_ratio: scaledDiv(R * R, rNew * rNew, scale),
    max_dumpable_share_of_pool: scaledDiv(S, rNew, scale),
    formula: 'p_floor = (R*Q) / (R+S)^2'
  };
}

/**
 * Render a fixed-point BigInt as a decimal string.
 * `scale` must be a power of ten; `decimals` defaults to the scale precision.
 */
export function formatFixed(value, { scale = FP_SCALE, decimals = 18 } = {}) {
  if (typeof value !== 'bigint') throw new TypeError('value must be a bigint');
  if (typeof scale !== 'bigint' || scale <= 0n) {
    throw new TypeError('scale must be a positive bigint');
  }
  if (!Number.isSafeInteger(decimals) || decimals < 0) {
    throw new TypeError('decimals must be a non-negative integer');
  }

  const digits = scale.toString().length - 1;
  if (scale !== 10n ** BigInt(digits)) {
    throw new TypeError('scale must be a power of ten');
  }
  if (decimals > digits) {
    throw new TypeError('decimals exceeds the scale precision');
  }

  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / scale;
  const fracFull = (abs % scale).toString().padStart(digits, '0');
  const frac = decimals > 0 ? `.${fracFull.slice(0, decimals)}` : '';
  return `${negative ? '-' : ''}${whole}${frac}`;
}

/**
 * Exact x*y=k invariant health report over time-ordered BigInt snapshots.
 * Extraction is flagged when k falls past toleranceBps:
 *   curr * 10000 < prev * (10000 - toleranceBps)
 */
export function invariantReportExact(snapshots, { toleranceBps = 0 } = {}) {
  if (!Array.isArray(snapshots) || snapshots.length < 2) {
    throw new TypeError('snapshots must be an array of at least two entries');
  }
  if (!Number.isSafeInteger(toleranceBps) || toleranceBps < 0 || toleranceBps > 10_000) {
    throw new TypeError('toleranceBps must be an integer in [0, 10000]');
  }

  for (const s of snapshots) {
    if (!Number.isSafeInteger(s.t)) {
      throw new TypeError('snapshot.t must be a unix-ms integer');
    }
    assertBigIntPositive(s.token_reserve, 'token_reserve');
    assertBigIntPositive(s.quote_reserve, 'quote_reserve');
  }

  const ordered = [...snapshots].sort((a, b) => a.t - b.t);
  const keep = 10_000n - BigInt(toleranceBps);

  const series = [];
  let peakK = -1n;
  let maxDrawdownBps = 0n;

  for (const s of ordered) {
    const k = s.token_reserve * s.quote_reserve;
    series.push({ t: s.t, k });
    if (k > peakK) peakK = k;

    const drawdownBps = ((peakK - k) * 10_000n) / peakK;
    if (drawdownBps > maxDrawdownBps) maxDrawdownBps = drawdownBps;
  }

  let violations = 0;
  for (let i = 1; i < series.length; i += 1) {
    const prev = series[i - 1].k;
    const curr = series[i].k;
    if (curr * 10_000n < prev * keep) {
      violations += 1;
      series[i].extraction_detected = true;
    }
  }

  return {
    snapshot_count: series.length,
    invariant_series: series,
    current_k: series[series.length - 1].k,
    peak_k: peakK,
    max_drawdown_bps: maxDrawdownBps,
    extraction_events: violations,
    healthy: violations === 0,
    rule: 'k may grow with retained fees; any decrease beyond tolerance flags liquidity extraction'
  };
}

/**
 * Exact floor-integrity check for BigInt reserve states.
 * `minRatio` is a BigInt scaled value (default 0n).
 */
export function floorIntactExact(
  { before, after, minRatio = 0n },
  { scale = FP_SCALE } = {}
) {
  if (typeof minRatio !== 'bigint') {
    throw new TypeError('minRatio must be a bigint');
  }

  const b = dynamicFloorPriceExact(before, { scale });
  const a = dynamicFloorPriceExact(after, { scale });
  const ratioDelta = a.floor_to_spot_ratio - b.floor_to_spot_ratio;

  return {
    intact: ratioDelta >= 0n && a.floor_to_spot_ratio >= minRatio,
    before_ratio: b.floor_to_spot_ratio,
    after_ratio: a.floor_to_spot_ratio,
    ratio_delta: ratioDelta
  };
}
