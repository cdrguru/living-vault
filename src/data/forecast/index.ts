import type { AssetRow, HarnessUsage, VaultDataset } from "../types";
import { attachAlternativeModelHints } from "./flags";
import { preparePairDailySeries } from "./prepare";
import { fitAndForecast } from "./smoothing";
import {
  DEFAULT_FORECAST_SETTINGS,
  type ForecastSettings,
  type PairForecast,
} from "./types";

export * from "./types";
export {
  addIsoDays,
  calendarSpanDays,
  pairKeyOf,
  preparePairDailySeries,
  type PrepareSeriesOptions,
} from "./prepare";
export {
  fitAndForecast,
  Z_80,
  type FitOptions,
  type SmoothingObservation,
} from "./smoothing";
export { attachAlternativeModelHints, evaluatePairFlags } from "./flags";
export {
  buildWalkForwardSnapshots,
  createForecastSnapshot,
  evaluateForecastSnapshots,
  evaluateHoldoutCutoff,
  FORECAST_SNAPSHOTS_STORAGE_KEY,
  loadSavedForecastSnapshots,
  upsertDailyForecastSnapshot,
} from "./snapshots";

export interface BuildForecastsOptions {
  settings?: Partial<ForecastSettings>;
  asOfDate?: string;
  assets?: AssetRow[];
}

function severityRank(pf: PairForecast): number {
  if (pf.flags.some((f) => f.severity === "high")) return 3;
  if (pf.flags.length > 0) return 2;
  if (pf.status === "forecasted") return 1;
  return 0;
}

/**
 * End-to-end 30-day forecast pipeline for every (asset, model) pair:
 * 1. Aggregate daily series with explicit gap days (no interpolation) and
 *    enforce the 14-day / 20-run eligibility floor.
 * 2. Fit volume-weighted Holt (or Holt-Winters for >= 8 weeks) for success
 *    rate, plus Holt / Holt-Winters for cost per run and daily cost.
 * 3. Attach read-only early-warning flags and sort flagged pairs to the top.
 */
export function buildPairForecasts(
  dataset: VaultDataset,
  harnessUsage: HarnessUsage[] = [],
  options: BuildForecastsOptions = {},
): PairForecast[] {
  const settings: ForecastSettings = {
    ...DEFAULT_FORECAST_SETTINGS,
    ...options.settings,
  };
  const seriesList = preparePairDailySeries(dataset, harnessUsage, {
    settings,
    asOfDate: options.asOfDate,
    assets: options.assets,
  });

  const rawForecasts: PairForecast[] = seriesList.map((series) => {
    if (!series.eligible) {
      return {
        series,
        status: "insufficient-data",
        currentSuccessRate:
          series.totalRuns > 0 ? series.totalSuccesses / series.totalRuns : null,
        forecastSuccessRate30d: null,
        currentCostPerRun:
          series.costBasis !== "none" && series.totalRuns > 0
            ? series.totalCost / series.totalRuns
            : null,
        forecastCostPerRun30d: null,
        costPerRunChangePct: null,
        successRateForecast: null,
        costPerRunForecast: null,
        dailyCostForecast: null,
        flags: [],
      };
    }

    const srObs = series.days.map((d) => ({
      date: d.date,
      value: d.successRate,
      weight: d.runs,
    }));
    const successRateForecast = fitAndForecast(srObs, {
      settings,
      volumeWeighted: true,
      clampMin: 0,
      clampMax: 1,
    });

    const hasCost = series.costBasis !== "none" && series.totalCost > 0;
    const costPerRunForecast = hasCost
      ? fitAndForecast(
          series.days.map((d) => ({
            date: d.date,
            value: d.costPerRun,
            weight: d.runs,
          })),
          {
            settings,
            volumeWeighted: true,
            clampMin: 0,
          },
        )
      : null;

    const dailyCostForecast = hasCost
      ? fitAndForecast(
          series.days.map((d) => ({
            date: d.date,
            value: d.totalCost,
            weight: 1,
          })),
          {
            settings,
            volumeWeighted: false,
            clampMin: 0,
          },
        )
      : null;

    const currentSuccessRate = successRateForecast.currentLevel;
    const forecastSuccessRate30d =
      successRateForecast.forecast[successRateForecast.forecast.length - 1]
        ?.point ?? null;
    const currentCostPerRun = costPerRunForecast?.currentLevel ?? null;
    const forecastCostPerRun30d =
      costPerRunForecast?.forecast[costPerRunForecast.forecast.length - 1]
        ?.point ?? null;
    const costPerRunChangePct =
      currentCostPerRun !== null &&
      currentCostPerRun > 0 &&
      forecastCostPerRun30d !== null
        ? (forecastCostPerRun30d - currentCostPerRun) / currentCostPerRun
        : null;

    return {
      series,
      status: "forecasted",
      currentSuccessRate,
      forecastSuccessRate30d,
      currentCostPerRun,
      forecastCostPerRun30d,
      costPerRunChangePct,
      successRateForecast,
      costPerRunForecast,
      dailyCostForecast,
      flags: [],
    };
  });

  const withFlags = attachAlternativeModelHints(rawForecasts, settings);

  return withFlags.sort((a, b) => {
    const byRank = severityRank(b) - severityRank(a);
    if (byRank !== 0) return byRank;
    if (b.flags.length !== a.flags.length) return b.flags.length - a.flags.length;
    return (
      b.series.totalRuns - a.series.totalRuns ||
      a.series.assetName.localeCompare(b.series.assetName) ||
      a.series.model.localeCompare(b.series.model)
    );
  });
}
