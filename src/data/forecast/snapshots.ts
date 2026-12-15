import { addIsoDays, preparePairDailySeries } from "./prepare";
import type { HarnessUsage, VaultDataset } from "../types";
import {
  DEFAULT_FORECAST_SETTINGS,
  type ErrorTrendPoint,
  type EvalHorizon,
  type ForecastAccuracyReport,
  type ForecastPoint,
  type ForecastSettings,
  type ForecastSnapshot,
  type HorizonErrorSummary,
  type PairAccuracySummary,
  type PairDailySeries,
  type PairForecast,
  type PairForecastSnapshotEntry,
} from "./types";

export const FORECAST_SNAPSHOTS_STORAGE_KEY = "living-vault:forecast-snapshots";
const MAX_SAVED_SNAPSHOTS = 90;
const HORIZONS: readonly EvalHorizon[] = [7, 14, 30];

/** Build a daily forecast snapshot from computed pair forecasts. */
export function createForecastSnapshot(
  forecasts: PairForecast[],
  createdDate: string,
  source: "saved" | "replay" = "saved",
): ForecastSnapshot {
  const entries: PairForecastSnapshotEntry[] = [];
  for (const pf of forecasts) {
    if (pf.status !== "forecasted" || !pf.successRateForecast) continue;
    entries.push({
      pairKey: pf.series.pairKey,
      assetId: pf.series.assetId,
      assetName: pf.series.assetName,
      assetType: pf.series.assetType,
      model: pf.series.model,
      costBasis: pf.series.costBasis,
      successRate: pf.successRateForecast.forecast,
      costPerRun: pf.costPerRunForecast?.forecast ?? [],
    });
  }
  return { createdDate, source, entries };
}

/** Read persisted daily snapshots from localStorage safely. */
export function loadSavedForecastSnapshots(
  storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage,
): ForecastSnapshot[] {
  try {
    const raw = storage?.getItem(FORECAST_SNAPSHOTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is ForecastSnapshot =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as ForecastSnapshot).createdDate === "string" &&
          Array.isArray((item as ForecastSnapshot).entries),
      )
      .sort((a, b) => a.createdDate.localeCompare(b.createdDate));
  } catch {
    return [];
  }
}

/**
 * Persist a daily forecast snapshot keyed by creation date. Idempotent per
 * date: if a snapshot for `snapshot.createdDate` already exists, it is kept
 * untouched so historical predictions are never retroactively rewritten.
 */
export function upsertDailyForecastSnapshot(
  snapshot: ForecastSnapshot,
  storage: Pick<Storage, "getItem" | "setItem"> | undefined = globalThis.localStorage,
): ForecastSnapshot[] {
  const existing = loadSavedForecastSnapshots(storage);
  if (snapshot.entries.length === 0) return existing;
  if (existing.some((s) => s.createdDate === snapshot.createdDate)) {
    return existing;
  }
  const next = [...existing, snapshot]
    .sort((a, b) => a.createdDate.localeCompare(b.createdDate))
    .slice(-MAX_SAVED_SNAPSHOTS);
  try {
    storage?.setItem(FORECAST_SNAPSHOTS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota / privacy-mode errors; in-memory return still works.
  }
  return next;
}

interface MetricAccumulator {
  absErrSum: number;
  apeSum: number;
  apeCount: number;
  inside80: number;
  count: number;
}

function emptyAcc(): MetricAccumulator {
  return { absErrSum: 0, apeSum: 0, apeCount: 0, inside80: 0, count: 0 };
}

function recordPoint(
  acc: MetricAccumulator,
  actual: number,
  pred: ForecastPoint,
): void {
  const absErr = Math.abs(actual - pred.point);
  acc.absErrSum += absErr;
  acc.count += 1;
  if (Math.abs(actual) > 1e-9) {
    acc.apeSum += absErr / Math.abs(actual);
    acc.apeCount += 1;
  }
  if (actual >= pred.lower80 - 1e-9 && actual <= pred.upper80 + 1e-9) {
    acc.inside80 += 1;
  }
}

function summarizeAcc(
  horizon: EvalHorizon,
  acc: MetricAccumulator,
): HorizonErrorSummary {
  return {
    horizon,
    evaluatedPoints: acc.count,
    mae: acc.count > 0 ? acc.absErrSum / acc.count : null,
    mape: acc.apeCount > 0 ? acc.apeSum / acc.apeCount : null,
    coverage80: acc.count > 0 ? acc.inside80 / acc.count : null,
  };
}

function emptyHorizonMap(): Record<EvalHorizon, MetricAccumulator> {
  return { 7: emptyAcc(), 14: emptyAcc(), 30: emptyAcc() };
}

function summarizeHorizonMap(
  map: Record<EvalHorizon, MetricAccumulator>,
): Record<EvalHorizon, HorizonErrorSummary> {
  return {
    7: summarizeAcc(7, map[7]),
    14: summarizeAcc(14, map[14]),
    30: summarizeAcc(30, map[30]),
  };
}

/**
 * Evaluate forecast snapshots against actual gap-filled daily series.
 * For each snapshot created on date D and horizon H in {7, 14, 30}, every
 * observed active day in (D, D + H] is matched against that date's forecast
 * point and 80% band to compute MAE, MAPE, and interval coverage.
 */
export function evaluateForecastSnapshots(
  snapshots: ForecastSnapshot[],
  actualSeries: PairDailySeries[],
): ForecastAccuracyReport {
  const actualByPair = new Map<
    string,
    Map<string, { successRate?: number; costPerRun?: number }>
  >();
  for (const series of actualSeries) {
    const byDate = new Map<
      string,
      { successRate?: number; costPerRun?: number }
    >();
    for (const day of series.days) {
      if (day.runs > 0) {
        byDate.set(day.date, {
          successRate: day.successRate,
          costPerRun: series.costBasis !== "none" ? day.costPerRun : undefined,
        });
      }
    }
    actualByPair.set(series.pairKey, byDate);
  }

  const overallSr = emptyHorizonMap();
  const overallCost = emptyHorizonMap();
  const perPairAcc = new Map<
    string,
    {
      entry: PairForecastSnapshotEntry;
      sr: Record<EvalHorizon, MetricAccumulator>;
      cost: Record<EvalHorizon, MetricAccumulator>;
    }
  >();
  const trendByDate = new Map<
    string,
    { sr: MetricAccumulator; cost: MetricAccumulator }
  >();

  for (const snap of snapshots) {
    const trendAcc = trendByDate.get(snap.createdDate) ?? {
      sr: emptyAcc(),
      cost: emptyAcc(),
    };
    trendByDate.set(snap.createdDate, trendAcc);

    for (const entry of snap.entries) {
      const actualDates = actualByPair.get(entry.pairKey);
      if (!actualDates) continue;

      let pairBucket = perPairAcc.get(entry.pairKey);
      if (!pairBucket) {
        pairBucket = {
          entry,
          sr: emptyHorizonMap(),
          cost: emptyHorizonMap(),
        };
        perPairAcc.set(entry.pairKey, pairBucket);
      }

      for (const pred of entry.successRate) {
        if (pred.date <= snap.createdDate) continue;
        const obs = actualDates.get(pred.date);
        if (obs?.successRate === undefined) continue;
        for (const h of HORIZONS) {
          if (pred.horizon <= h) {
            recordPoint(overallSr[h], obs.successRate, pred);
            recordPoint(pairBucket.sr[h], obs.successRate, pred);
          }
        }
        if (pred.horizon <= 30) {
          recordPoint(trendAcc.sr, obs.successRate, pred);
        }
      }

      for (const pred of entry.costPerRun) {
        if (pred.date <= snap.createdDate) continue;
        const obs = actualDates.get(pred.date);
        if (obs?.costPerRun === undefined) continue;
        for (const h of HORIZONS) {
          if (pred.horizon <= h) {
            recordPoint(overallCost[h], obs.costPerRun, pred);
            recordPoint(pairBucket.cost[h], obs.costPerRun, pred);
          }
        }
        if (pred.horizon <= 30) {
          recordPoint(trendAcc.cost, obs.costPerRun, pred);
        }
      }
    }
  }

  const byPair = new Map<string, PairAccuracySummary>();
  for (const [pairKey, bucket] of perPairAcc.entries()) {
    const srSummary = summarizeHorizonMap(bucket.sr);
    const costSummary = summarizeHorizonMap(bucket.cost);
    if (
      srSummary[30].evaluatedPoints === 0 &&
      costSummary[30].evaluatedPoints === 0
    ) {
      continue;
    }
    byPair.set(pairKey, {
      pairKey,
      assetId: bucket.entry.assetId,
      assetName: bucket.entry.assetName,
      assetType: bucket.entry.assetType,
      model: bucket.entry.model,
      successRate: srSummary,
      costPerRun: costSummary,
      overallSuccessMae: srSummary[30].mae,
      overallSuccessMape: srSummary[30].mape,
      overallSuccessCoverage80: srSummary[30].coverage80,
      overallCostMae: costSummary[30].mae,
      overallCostMape: costSummary[30].mape,
      overallCostCoverage80: costSummary[30].coverage80,
    });
  }

  const worstPairs = [...byPair.values()]
    .filter((p) => p.overallSuccessMae !== null || p.overallCostMae !== null)
    .sort((a, b) => {
      const aErr = a.overallSuccessMae ?? -1;
      const bErr = b.overallSuccessMae ?? -1;
      if (bErr !== aErr) return bErr - aErr;
      return (
        (b.overallCostMae ?? -1) - (a.overallCostMae ?? -1) ||
        a.assetName.localeCompare(b.assetName)
      );
    })
    .slice(0, 5);

  const errorTrend: ErrorTrendPoint[] = [...trendByDate.entries()]
    .filter(([, acc]) => acc.sr.count > 0 || acc.cost.count > 0)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([createdDate, acc]) => ({
      createdDate,
      evaluatedPoints: acc.sr.count || acc.cost.count,
      successMae: acc.sr.count > 0 ? acc.sr.absErrSum / acc.sr.count : null,
      successCoverage80: acc.sr.count > 0 ? acc.sr.inside80 / acc.sr.count : null,
      costMae: acc.cost.count > 0 ? acc.cost.absErrSum / acc.cost.count : null,
      costCoverage80:
        acc.cost.count > 0 ? acc.cost.inside80 / acc.cost.count : null,
    }));

  return {
    snapshotCount: snapshots.length,
    evaluatedPairs: byPair.size,
    overallSuccessRate: summarizeHorizonMap(overallSr),
    overallCostPerRun: summarizeHorizonMap(overallCost),
    worstPairs,
    byPair,
    errorTrend,
  };
}

/**
 * Generate genuine out-of-sample walk-forward snapshots from historical dates
 * strictly before the end of the dataset (using only logs <= cutoffDate for
 * each snapshot). Gives immediate Forecast-vs-Actuals visibility on existing
 * history without data leakage.
 */
export function buildWalkForwardSnapshots(
  dataset: VaultDataset,
  harnessUsage: HarnessUsage[],
  buildForecastsFn: (
    ds: VaultDataset,
    hu: HarnessUsage[],
    opts: { settings?: Partial<ForecastSettings>; asOfDate?: string },
  ) => PairForecast[],
  settings: Partial<ForecastSettings> = {},
  stepDays = 7,
): ForecastSnapshot[] {
  const merged = { ...DEFAULT_FORECAST_SETTINGS, ...settings };
  const dates = [...new Set(dataset.utilization.map((r) => r.date))].sort((a, b) =>
    a.localeCompare(b),
  );
  if (dates.length < 2) return [];
  const firstDate = dates[0];
  const latestDate = dates[dates.length - 1];
  const earliestCutoff = addIsoDays(firstDate, merged.minHistoryDays);
  const latestCutoff = addIsoDays(latestDate, -7);
  if (earliestCutoff > latestCutoff) return [];

  const snapshots: ForecastSnapshot[] = [];
  for (
    let cutoff = earliestCutoff;
    cutoff <= latestCutoff;
    cutoff = addIsoDays(cutoff, Math.max(1, stepDays))
  ) {
    const forecasts = buildForecastsFn(dataset, harnessUsage, {
      settings: merged,
      asOfDate: cutoff,
    });
    const snap = createForecastSnapshot(forecasts, cutoff, "replay");
    if (snap.entries.length > 0) snapshots.push(snap);
  }
  // Ensure the exact 30-day holdout cutoff is included when history allows it.
  const holdout30 = addIsoDays(latestDate, -30);
  if (
    holdout30 >= earliestCutoff &&
    holdout30 <= latestCutoff &&
    !snapshots.some((s) => s.createdDate === holdout30)
  ) {
    const forecasts = buildForecastsFn(dataset, harnessUsage, {
      settings: merged,
      asOfDate: holdout30,
    });
    const snap = createForecastSnapshot(forecasts, holdout30, "replay");
    if (snap.entries.length > 0) {
      snapshots.push(snap);
      snapshots.sort((a, b) => a.createdDate.localeCompare(b.createdDate));
    }
  }
  return snapshots;
}

/** Helper to evaluate one single holdout cutoff date cleanly (used by backtest CLI). */
export function evaluateHoldoutCutoff(
  dataset: VaultDataset,
  harnessUsage: HarnessUsage[],
  cutoffDate: string,
  buildForecastsFn: (
    ds: VaultDataset,
    hu: HarnessUsage[],
    opts: { settings?: Partial<ForecastSettings>; asOfDate?: string },
  ) => PairForecast[],
  settings: Partial<ForecastSettings> = {},
): {
  snapshot: ForecastSnapshot;
  report: ForecastAccuracyReport;
} {
  const trainForecasts = buildForecastsFn(dataset, harnessUsage, {
    settings,
    asOfDate: cutoffDate,
  });
  const snapshot = createForecastSnapshot(trainForecasts, cutoffDate, "replay");
  const fullSeries = preparePairDailySeries(dataset, harnessUsage, { settings });
  const report = evaluateForecastSnapshots([snapshot], fullSeries);
  return { snapshot, report };
}
