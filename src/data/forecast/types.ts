import type { AssetType } from "../types";

/** Configurable thresholds and smoothing parameters for pair forecasting. */
export interface ForecastSettings {
  /** Forecast horizon in days (default 30). */
  horizonDays: number;
  /** Minimum inclusive calendar days of history required to forecast (default 14). */
  minHistoryDays: number;
  /** Minimum total runs required to forecast (default 20). */
  minTotalRuns: number;
  /** Minimum calendar days of history before enabling weekly seasonality (default 56 = 8 weeks). */
  seasonalMinDays: number;
  /** Seasonal period in days when Holt-Winters is active (default 7). */
  seasonalPeriod: number;
  /** Grid search step size for alpha and beta (default 0.05). */
  gridStep: number;
  /** Optional manual override for level smoothing alpha (0..1); null uses grid search. */
  alphaOverride: number | null;
  /** Optional manual override for trend smoothing beta (0..1); null uses grid search. */
  betaOverride: number | null;
  /** Optional manual override for seasonal smoothing gamma (0..1); null uses grid search. */
  gammaOverride: number | null;
  /** Flag "trending down" if forecast success rate falls below this floor (default 0.80). */
  successRateThreshold: number;
  /** Flag "trending down" if trend < 0 and 30-day projected drop exceeds this amount (default 0.10). */
  maxSuccessDrop: number;
  /** Flag "cost rising" if 30-day forecast cost per run rises more than this fraction (default 0.25). */
  costRiseThreshold: number;
}

export const DEFAULT_FORECAST_SETTINGS: ForecastSettings = {
  horizonDays: 30,
  minHistoryDays: 14,
  minTotalRuns: 20,
  seasonalMinDays: 56,
  seasonalPeriod: 7,
  gridStep: 0.05,
  alphaOverride: null,
  betaOverride: null,
  gammaOverride: null,
  successRateThreshold: 0.8,
  maxSuccessDrop: 0.1,
  costRiseThreshold: 0.25,
};

/** How daily cost was sourced for a pair series. */
export type ForecastCostBasis = "direct" | "allocated" | "none";

/** One calendar day in a (asset, model) pair's gap-filled history. */
export interface DailyPairPoint {
  date: string;
  runs: number;
  successes: number;
  /** Undefined on zero-run gap days (never interpolated). */
  successRate: number | undefined;
  /** Total cost in USD for this pair on this day (0 on zero-run days). */
  totalCost: number;
  /** Cost per run in USD; undefined on zero-run days. */
  costPerRun: number | undefined;
}

/** Gap-filled daily series for one (asset, model) pair. */
export interface PairDailySeries {
  pairKey: string;
  assetId: string;
  assetName: string;
  assetSlug: string;
  assetType: AssetType;
  model: string;
  startDate: string;
  endDate: string;
  historyDays: number;
  activeDays: number;
  totalRuns: number;
  totalSuccesses: number;
  totalCost: number;
  costBasis: ForecastCostBasis;
  eligible: boolean;
  insufficientReason?: string;
  days: DailyPairPoint[];
}

export type SmoothingMethod = "holt" | "holt-winters";

/** One forecasted future day with an 80% prediction interval. */
export interface ForecastPoint {
  date: string;
  horizon: number;
  point: number;
  lower80: number;
  upper80: number;
}

/** Fitted smoothing model and 30-day forecast for one metric. */
export interface MetricForecast {
  method: SmoothingMethod;
  alpha: number;
  beta: number;
  gamma: number | null;
  /** Current smoothed level at the end of history. */
  currentLevel: number;
  /** Current daily trend component at the end of history. */
  dailyTrend: number;
  /** One-step-ahead residual standard deviation used for 80% bands. */
  residualStd: number;
  /** In-sample fitted one-step-ahead values aligned with active history dates. */
  fitted: { date: string; value: number }[];
  /** Point forecasts + 80% prediction intervals for horizons 1..horizonDays. */
  forecast: ForecastPoint[];
}

export type EarlyWarningKind = "trending-down" | "cost-rising";
export type EarlyWarningSeverity = "high" | "medium";
/** Read-only recommendation labels; Living Vault never executes actions itself. */
export type SuggestedActionLabel =
  | "review"
  | "consider reroute"
  | "consider retire";

export interface EarlyWarningFlag {
  kind: EarlyWarningKind;
  severity: EarlyWarningSeverity;
  reason: string;
  suggestedAction: SuggestedActionLabel;
  /** First forecast horizon day the threshold is crossed, when applicable. */
  crossingDay?: number;
}

/** Complete forecast result for one (asset, model) pair. */
export interface PairForecast {
  series: PairDailySeries;
  status: "forecasted" | "insufficient-data";
  /** Latest observed (or smoothed) success rate. */
  currentSuccessRate: number | null;
  /** Day-30 projected success rate. */
  forecastSuccessRate30d: number | null;
  /** Latest observed (or smoothed) cost per run. */
  currentCostPerRun: number | null;
  /** Day-30 projected cost per run. */
  forecastCostPerRun30d: number | null;
  /** Signed fractional change in cost per run over 30 days, or null when unpriced. */
  costPerRunChangePct: number | null;
  successRateForecast: MetricForecast | null;
  costPerRunForecast: MetricForecast | null;
  dailyCostForecast: MetricForecast | null;
  flags: EarlyWarningFlag[];
}

/** Compact daily snapshot of one pair's forecast, saved on its creation date. */
export interface PairForecastSnapshotEntry {
  pairKey: string;
  assetId: string;
  assetName: string;
  assetType: AssetType;
  model: string;
  costBasis: ForecastCostBasis;
  successRate: ForecastPoint[];
  costPerRun: ForecastPoint[];
}

/** One day's snapshot across all forecastable pairs. */
export interface ForecastSnapshot {
  createdDate: string;
  source: "saved" | "replay";
  entries: PairForecastSnapshotEntry[];
}

export type EvalHorizon = 7 | 14 | 30;

export interface HorizonErrorSummary {
  horizon: EvalHorizon;
  evaluatedPoints: number;
  mae: number | null;
  mape: number | null;
  coverage80: number | null;
}

export interface PairAccuracySummary {
  pairKey: string;
  assetId: string;
  assetName: string;
  assetType: AssetType;
  model: string;
  successRate: Record<EvalHorizon, HorizonErrorSummary>;
  costPerRun: Record<EvalHorizon, HorizonErrorSummary>;
  /** Overall 30-day window success-rate MAE (used for sorting worst pairs). */
  overallSuccessMae: number | null;
  overallSuccessMape: number | null;
  overallSuccessCoverage80: number | null;
  overallCostMae: number | null;
  overallCostMape: number | null;
  overallCostCoverage80: number | null;
}

export interface ErrorTrendPoint {
  createdDate: string;
  evaluatedPoints: number;
  successMae: number | null;
  successCoverage80: number | null;
  costMae: number | null;
  costCoverage80: number | null;
}

export interface ForecastAccuracyReport {
  snapshotCount: number;
  evaluatedPairs: number;
  overallSuccessRate: Record<EvalHorizon, HorizonErrorSummary>;
  overallCostPerRun: Record<EvalHorizon, HorizonErrorSummary>;
  worstPairs: PairAccuracySummary[];
  byPair: Map<string, PairAccuracySummary>;
  errorTrend: ErrorTrendPoint[];
}
