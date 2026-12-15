import { addIsoDays } from "./prepare";
import {
  DEFAULT_FORECAST_SETTINGS,
  type ForecastPoint,
  type ForecastSettings,
  type MetricForecast,
  type SmoothingMethod,
} from "./types";

/** Two-sided 80% normal quantile (90th percentile). */
export const Z_80 = 1.2815515655446004;

export interface SmoothingObservation {
  date: string;
  /** Observed value for this calendar day, or undefined on zero-run gap days. */
  value: number | undefined;
  /** Observation weight (run volume for success rate; 1 for unweighted series). */
  weight: number;
}

export interface FitOptions {
  settings?: Partial<ForecastSettings>;
  /** Weight updates and fitting error by observation weight (true for success rate). */
  volumeWeighted?: boolean;
  /** Optional lower clamp on forecasted points and bands (0 for rate and cost). */
  clampMin?: number;
  /** Optional upper clamp on forecasted points and bands (1 for success rate). */
  clampMax?: number;
}

interface ActivePoint {
  index: number;
  date: string;
  value: number;
  weight: number;
}

function clamp(value: number, min?: number, max?: number): number {
  let out = value;
  if (min !== undefined && out < min) out = min;
  if (max !== undefined && out > max) out = max;
  return out;
}

function roundParam(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** Build grid search candidates in [start, end] with step size `step`. */
function buildGrid(start: number, end: number, step: number): number[] {
  const safeStep = Math.max(0.01, Math.min(0.5, step));
  const out: number[] = [];
  for (let v = start; v <= end + 1e-9; v += safeStep) {
    out.push(roundParam(Math.min(end, v)));
  }
  return out;
}

/** Weighted least-squares line y = intercept + slope * t over active points. */
function weightedLinearFit(points: ActivePoint[]): {
  intercept: number;
  slope: number;
} {
  if (points.length === 0) return { intercept: 0, slope: 0 };
  if (points.length === 1) return { intercept: points[0].value, slope: 0 };

  let sumW = 0;
  let sumWX = 0;
  let sumWY = 0;
  for (const pt of points) {
    const w = pt.weight > 0 ? pt.weight : 1;
    sumW += w;
    sumWX += w * pt.index;
    sumWY += w * pt.value;
  }
  if (sumW <= 0) return { intercept: points[0].value, slope: 0 };

  const meanX = sumWX / sumW;
  const meanY = sumWY / sumW;
  let num = 0;
  let den = 0;
  for (const pt of points) {
    const w = pt.weight > 0 ? pt.weight : 1;
    const dx = pt.index - meanX;
    num += w * dx * (pt.value - meanY);
    den += w * dx * dx;
  }
  const slope = den > 1e-12 ? num / den : 0;
  const intercept = meanY - slope * meanX;
  return { intercept, slope };
}

/**
 * Initialize additive seasonal components (zero-centered) from detrended active
 * observations. Returns null if fewer than 5 of the `period` weekday slots have
 * any observation, so we fall back to non-seasonal Holt rather than inventing
 * seasonality for unobserved weekdays.
 */
function initializeSeasonals(
  active: ActivePoint[],
  period: number,
  intercept: number,
  slope: number,
): number[] | null {
  const initSpanEnd = active[0].index + period * 4;
  const firstWindow = active.filter((pt) => pt.index < initSpanEnd);
  const sample = firstWindow.length >= period * 2 ? firstWindow : active;

  const slotSum = new Array<number>(period).fill(0);
  const slotWeight = new Array<number>(period).fill(0);
  for (const pt of sample) {
    const slot = pt.index % period;
    const w = pt.weight > 0 ? pt.weight : 1;
    const detrended = pt.value - (intercept + slope * pt.index);
    slotSum[slot] += w * detrended;
    slotWeight[slot] += w;
  }

  const populatedSlots = slotWeight.filter((w) => w > 0).length;
  if (populatedSlots < Math.min(5, period)) return null;

  const raw = slotSum.map((s, i) => (slotWeight[i] > 0 ? s / slotWeight[i] : 0));
  const mean = raw.reduce((a, b) => a + b, 0) / period;
  return raw.map((v) => v - mean);
}

interface FilterRunResult {
  level: number;
  trend: number;
  seasonals: number[] | null;
  wmse: number;
  residualStd: number;
  fitted: { date: string; value: number }[];
}

/**
 * Run one pass of Holt (or additive Holt-Winters) across the gap-filled
 * calendar series. Zero-run gap days (value === undefined) advance the level by
 * trend without inventing an observation or emitting a residual.
 */
function runSmoothingFilter(
  observations: SmoothingObservation[],
  firstActiveIndex: number,
  initLevel: number,
  initTrend: number,
  initSeasonals: number[] | null,
  alpha: number,
  beta: number,
  gamma: number,
  period: number,
  meanActiveWeight: number,
  volumeWeighted: boolean,
): FilterRunResult {
  let level = initLevel;
  let trend = initTrend;
  const seasonals = initSeasonals ? [...initSeasonals] : null;

  let weightedSqErr = 0;
  let totalErrWeight = 0;
  let errCount = 0;
  let prevActiveIndex = firstActiveIndex - 1;
  const fitted: { date: string; value: number }[] = [];

  for (let t = firstActiveIndex; t < observations.length; t += 1) {
    const obs = observations[t];
    const sIdx = t % period;
    const seasonalComponent = seasonals ? seasonals[sIdx] : 0;
    const prediction = level + trend + seasonalComponent;

    if (obs.value === undefined || !Number.isFinite(obs.value)) {
      // Gap day: advance state linearly without interpolating an observation.
      level = level + trend;
      continue;
    }

    const gapDays = Math.max(1, t - prevActiveIndex);
    prevActiveIndex = t;

    const err = obs.value - prediction;
    fitted.push({ date: obs.date, value: prediction });

    // Evaluate one-step-ahead error from the second active point onward so
    // initial alignment does not understate residual variance.
    if (t > firstActiveIndex) {
      const errW = volumeWeighted && obs.weight > 0 ? obs.weight : 1;
      weightedSqErr += errW * err * err;
      totalErrWeight += errW;
      errCount += 1;
    }

    // Volume-weighted update: low-volume days scale alpha down proportionally
    // to mean volume (capped at 1) so thin days cannot swing the trend.
    const volumeScale =
      volumeWeighted && meanActiveWeight > 0
        ? Math.min(1, Math.max(0, obs.weight) / meanActiveWeight)
        : 1;
    const alphaEff = alpha * volumeScale;

    const prevLevel = level;
    level = prevLevel + trend + alphaEff * err;
    // Scale trend innovation by gapDays so a jump after a multi-day gap is
    // converted into a per-calendar-day slope rather than a 1-day spike.
    trend = trend + (beta * (level - prevLevel - trend)) / gapDays;

    if (seasonals) {
      const deltaS = gamma * (1 - alphaEff) * err;
      seasonals[sIdx] += deltaS;
      // Keep additive seasonal indices zero-centered so level and seasonals do not drift.
      const shift = deltaS / period;
      for (let j = 0; j < period; j += 1) {
        seasonals[j] -= shift;
      }
    }
  }

  const wmse = totalErrWeight > 0 ? weightedSqErr / totalErrWeight : 0;
  const paramCount = seasonals ? 3 : 2;
  const dofScale = errCount > paramCount ? errCount / (errCount - paramCount) : 1;
  const residualStd = Math.sqrt(Math.max(0, wmse * dofScale));

  return { level, trend, seasonals, wmse, residualStd, fitted };
}

/**
 * Fit Holt's linear exponential smoothing (or additive Holt-Winters with period
 * 7 when history >= seasonalMinDays) via one-step-ahead grid search, and return
 * a multi-step point forecast with 80% prediction intervals.
 */
export function fitAndForecast(
  observations: SmoothingObservation[],
  options: FitOptions = {},
): MetricForecast {
  const settings: ForecastSettings = {
    ...DEFAULT_FORECAST_SETTINGS,
    ...options.settings,
  };
  const volumeWeighted = options.volumeWeighted ?? false;
  const { clampMin, clampMax } = options;

  const active: ActivePoint[] = [];
  for (let i = 0; i < observations.length; i += 1) {
    const obs = observations[i];
    if (obs.value !== undefined && Number.isFinite(obs.value)) {
      active.push({
        index: i,
        date: obs.date,
        value: obs.value,
        weight: obs.weight > 0 ? obs.weight : 1,
      });
    }
  }

  const lastDate =
    observations.length > 0
      ? observations[observations.length - 1].date
      : new Date().toISOString().slice(0, 10);

  if (active.length === 0) {
    const zero = clamp(0, clampMin, clampMax);
    return {
      method: "holt",
      alpha: settings.alphaOverride ?? 0.3,
      beta: settings.betaOverride ?? 0.1,
      gamma: null,
      currentLevel: zero,
      dailyTrend: 0,
      residualStd: 0,
      fitted: [],
      forecast: Array.from({ length: settings.horizonDays }, (_, i) => ({
        date: addIsoDays(lastDate, i + 1),
        horizon: i + 1,
        point: zero,
        lower80: zero,
        upper80: zero,
      })),
    };
  }

  if (active.length === 1) {
    const level = clamp(active[0].value, clampMin, clampMax);
    return {
      method: "holt",
      alpha: settings.alphaOverride ?? 0.3,
      beta: settings.betaOverride ?? 0.1,
      gamma: null,
      currentLevel: level,
      dailyTrend: 0,
      residualStd: 0,
      fitted: [{ date: active[0].date, value: level }],
      forecast: Array.from({ length: settings.horizonDays }, (_, i) => ({
        date: addIsoDays(lastDate, i + 1),
        horizon: i + 1,
        point: level,
        lower80: level,
        upper80: level,
      })),
    };
  }

  const meanActiveWeight =
    active.reduce((sum, pt) => sum + pt.weight, 0) / active.length;
  const period = settings.seasonalPeriod;
  const wantSeasonal = observations.length >= settings.seasonalMinDays;

  // Initial level and slope from weighted OLS on the opening slice of history.
  const initSliceSize = wantSeasonal
    ? Math.min(active.length, Math.max(period * 2, 28))
    : Math.min(active.length, Math.max(2, Math.min(14, Math.ceil(active.length / 2))));
  const { intercept, slope } = weightedLinearFit(active.slice(0, initSliceSize));
  const firstActiveIndex = active[0].index;
  const initLevel = intercept + slope * (firstActiveIndex - 1);
  const initTrend = slope;

  const initSeasonals = wantSeasonal
    ? initializeSeasonals(active, period, intercept, slope)
    : null;
  const method: SmoothingMethod = initSeasonals ? "holt-winters" : "holt";

  const alphaGrid =
    settings.alphaOverride !== null
      ? [clamp(settings.alphaOverride, 0.01, 0.99)]
      : buildGrid(settings.gridStep, 0.95, settings.gridStep);
  const betaGrid =
    settings.betaOverride !== null
      ? [clamp(settings.betaOverride, 0, 0.99)]
      : buildGrid(0, 0.5, settings.gridStep);
  const gammaGrid = !initSeasonals
    ? [0]
    : settings.gammaOverride !== null
      ? [clamp(settings.gammaOverride, 0.01, 0.99)]
      : [0.05, 0.15, 0.25, 0.35, 0.5];

  let bestAlpha = alphaGrid[0];
  let bestBeta = betaGrid[0];
  let bestGamma = gammaGrid[0];
  let bestResult: FilterRunResult | null = null;

  for (const alpha of alphaGrid) {
    for (const beta of betaGrid) {
      // Standard Holt stability constraint: keep trend smoothing <= level smoothing
      // when fitting automatically so trend does not oscillate on noisy/short series.
      if (settings.betaOverride === null && beta > alpha + 1e-9) continue;
      for (const gamma of gammaGrid) {
        const res = runSmoothingFilter(
          observations,
          firstActiveIndex,
          initLevel,
          initTrend,
          initSeasonals,
          alpha,
          beta,
          gamma,
          period,
          meanActiveWeight,
          volumeWeighted,
        );
        if (!bestResult || res.wmse < bestResult.wmse - 1e-12) {
          bestResult = res;
          bestAlpha = alpha;
          bestBeta = beta;
          bestGamma = gamma;
        }
      }
    }
  }

  const final = bestResult!;
  const forecast: ForecastPoint[] = [];
  const lastIndex = observations.length - 1;
  let varianceAcc = 1;

  for (let h = 1; h <= settings.horizonDays; h += 1) {
    if (h > 1) {
      const j = h - 1;
      const seasonalTerm =
        final.seasonals && j % period === 0 ? bestGamma * (1 - bestAlpha) : 0;
      const cj = bestAlpha + j * bestAlpha * bestBeta + seasonalTerm;
      varianceAcc += cj * cj;
    }
    const seasonalOffset = final.seasonals
      ? final.seasonals[(lastIndex + h) % period]
      : 0;
    const rawPoint = final.level + h * final.trend + seasonalOffset;
    const halfWidth = Z_80 * final.residualStd * Math.sqrt(varianceAcc);
    forecast.push({
      date: addIsoDays(lastDate, h),
      horizon: h,
      point: clamp(rawPoint, clampMin, clampMax),
      lower80: clamp(rawPoint - halfWidth, clampMin, clampMax),
      upper80: clamp(rawPoint + halfWidth, clampMin, clampMax),
    });
  }

  return {
    method,
    alpha: bestAlpha,
    beta: bestBeta,
    gamma: final.seasonals ? bestGamma : null,
    currentLevel: clamp(final.level, clampMin, clampMax),
    dailyTrend: final.trend,
    residualStd: final.residualStd,
    fitted: final.fitted.map((pt) => ({
      date: pt.date,
      value: clamp(pt.value, clampMin, clampMax),
    })),
    forecast,
  };
}
