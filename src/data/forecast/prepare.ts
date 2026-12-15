import { harnessSpend, modelRate, pricing } from "../harnessCost";
import type {
  AssetRow,
  HarnessUsage,
  UtilizationRow,
  VaultDataset,
} from "../types";
import {
  DEFAULT_FORECAST_SETTINGS,
  type DailyPairPoint,
  type ForecastCostBasis,
  type ForecastSettings,
  type PairDailySeries,
} from "./types";

const DAY_MS = 86_400_000;

/** Add `offsetDays` calendar days to an ISO `YYYY-MM-DD` date string (UTC). */
export function addIsoDays(isoDate: string, offsetDays: number): string {
  const ms = Date.parse(`${isoDate}T00:00:00.000Z`);
  return new Date(ms + offsetDays * DAY_MS).toISOString().slice(0, 10);
}

/** Inclusive calendar days between two ISO `YYYY-MM-DD` dates. */
export function calendarSpanDays(startIso: string, endIso: string): number {
  const start = Date.parse(`${startIso}T00:00:00.000Z`);
  const end = Date.parse(`${endIso}T00:00:00.000Z`);
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return 0;
  return Math.round((end - start) / DAY_MS) + 1;
}

/** Stable identifier for an (asset, model) pair. */
export function pairKeyOf(assetId: string, model: string): string {
  return `${assetId}::${model}`;
}

interface DailyHarnessPool {
  /** Estimated USD spend per day for the matching harness. */
  dailySpend: Map<string, number>;
  /** Effective USD per 1M tokens for each model (cache-aware when available). */
  effectiveModelRate: Map<string, number>;
}

/**
 * Derive daily harness spend from the matching harness's daily token totals and
 * cache-aware blended rate (from harnessCost.ts). Used only when per-asset
 * UtilizationRow.cost is untracked (all zero).
 */
function buildDailyHarnessPool(
  dataset: VaultDataset,
  harnessUsage: HarnessUsage[],
): DailyHarnessPool | null {
  if (harnessUsage.length === 0) return null;
  const targetSource = dataset.telemetryMeta?.source ?? "claude-code";
  const rawHarness = harnessUsage.find((h) => h.source === targetSource);
  if (!rawHarness || !rawHarness.daily?.length) return null;
  const priced = harnessSpend([rawHarness], pricing).find(
    (row) => row.source === targetSource && row.priced,
  );
  if (!priced || priced.cost <= 0 || priced.tokens <= 0) return null;

  // Effective blended dollars per billable token for this harness (captures
  // cache-read pricing from componentsByModel when present).
  const dollarsPerToken = priced.cost / priced.tokens;
  const dailySpend = new Map<string, number>();
  for (const day of rawHarness.daily) {
    if (day.tokens > 0) {
      dailySpend.set(day.date, day.tokens * dollarsPerToken);
    }
  }
  const effectiveModelRate = new Map<string, number>();
  for (const m of priced.byModel) {
    if (m.rate > 0) effectiveModelRate.set(m.model, m.rate);
  }
  return { dailySpend, effectiveModelRate };
}

function modelWeightRate(model: string, pool: DailyHarnessPool): number {
  const fromPool = pool.effectiveModelRate.get(model);
  if (fromPool !== undefined && fromPool > 0) return fromPool;
  const listRate = modelRate(model === "unknown" ? null : model, pricing);
  return listRate > 0 ? listRate : 1;
}

/**
 * Resolve daily cost for every utilization row.
 * - Direct: when any row carries positive cost (and tracked.cost !== false),
 *   use row.cost as-is.
 * - Allocated: when per-asset cost is untracked (all zero), allocate each day's
 *   matching harness daily spend pool across that day's rows weighted by
 *   `invocations * effectiveModelRate(model)` so the daily pool is conserved.
 * - None: neither source has cost data.
 */
function resolveRowCosts(
  dataset: VaultDataset,
  harnessUsage: HarnessUsage[],
): { costByRowId: Map<string, number>; costBasis: ForecastCostBasis } {
  const costTracked = dataset.telemetryMeta?.tracked.cost !== false;
  const hasDirectCost =
    costTracked && dataset.utilization.some((row) => row.cost > 0);
  if (hasDirectCost) {
    return {
      costByRowId: new Map(dataset.utilization.map((row) => [row.id, row.cost])),
      costBasis: "direct",
    };
  }

  const pool = buildDailyHarnessPool(dataset, harnessUsage);
  if (!pool) {
    return { costByRowId: new Map(), costBasis: "none" };
  }

  // Group rows by date to conserve each day's spend pool across all pairs active that day.
  const rowsByDate = new Map<string, UtilizationRow[]>();
  for (const row of dataset.utilization) {
    const bucket = rowsByDate.get(row.date);
    if (bucket) bucket.push(row);
    else rowsByDate.set(row.date, [row]);
  }

  const costByRowId = new Map<string, number>();
  let anyAllocated = false;
  for (const [date, rows] of rowsByDate.entries()) {
    const daySpend = pool.dailySpend.get(date) ?? 0;
    if (daySpend <= 0) continue;
    let totalWeight = 0;
    const weights: number[] = [];
    for (const row of rows) {
      const model = row.model ?? "unknown";
      const w = row.invocations * modelWeightRate(model, pool);
      weights.push(w);
      totalWeight += w;
    }
    if (totalWeight <= 0) continue;
    for (let i = 0; i < rows.length; i += 1) {
      const share = (weights[i] / totalWeight) * daySpend;
      costByRowId.set(rows[i].id, share);
      if (share > 0) anyAllocated = true;
    }
  }

  return {
    costByRowId,
    costBasis: anyAllocated ? "allocated" : "none",
  };
}

export interface PrepareSeriesOptions {
  settings?: Partial<ForecastSettings>;
  /** Optional inclusive cutoff date (`YYYY-MM-DD`); rows after this date are ignored. */
  asOfDate?: string;
  /** Optional asset subset (for example filteredAssets); defaults to dataset.assets. */
  assets?: AssetRow[];
}

/**
 * Aggregate UtilizationRow logs into explicit gap-filled daily series per
 * (asset, model) pair. Zero-run gap days are emitted with runs = 0 and
 * successRate = undefined (never interpolated). Pairs below the configured
 * history-day or run-count floor are returned with eligible = false.
 */
export function preparePairDailySeries(
  dataset: VaultDataset,
  harnessUsage: HarnessUsage[] = [],
  options: PrepareSeriesOptions = {},
): PairDailySeries[] {
  const settings: ForecastSettings = {
    ...DEFAULT_FORECAST_SETTINGS,
    ...options.settings,
  };
  const assetList = options.assets ?? dataset.assets;
  const assetById = new Map(assetList.map((a) => [a.id, a]));
  const { costByRowId, costBasis } = resolveRowCosts(dataset, harnessUsage);

  // Aggregate raw rows by (assetId, model, date).
  const byPair = new Map<
    string,
    {
      asset: AssetRow;
      model: string;
      byDate: Map<string, { runs: number; successes: number; cost: number }>;
    }
  >();

  for (const row of dataset.utilization) {
    if (options.asOfDate && row.date > options.asOfDate) continue;
    const asset = assetById.get(row.assetId);
    if (!asset) continue;
    const model = row.model ?? "unknown";
    const key = pairKeyOf(asset.id, model);
    let entry = byPair.get(key);
    if (!entry) {
      entry = { asset, model, byDate: new Map() };
      byPair.set(key, entry);
    }
    const day = entry.byDate.get(row.date) ?? {
      runs: 0,
      successes: 0,
      cost: 0,
    };
    day.runs += row.invocations;
    day.successes += row.successes;
    day.cost += costByRowId.get(row.id) ?? 0;
    entry.byDate.set(row.date, day);
  }

  const seriesList: PairDailySeries[] = [];
  for (const [pairKey, entry] of byPair.entries()) {
    const observedDates = [...entry.byDate.keys()].sort((a, b) =>
      a.localeCompare(b),
    );
    if (observedDates.length === 0) continue;

    const startDate = observedDates[0];
    const endDate = observedDates[observedDates.length - 1];
    const historyDays = calendarSpanDays(startDate, endDate);
    const days: DailyPairPoint[] = [];

    let totalRuns = 0;
    let totalSuccesses = 0;
    let totalCost = 0;
    let activeDays = 0;

    for (let offset = 0; offset < historyDays; offset += 1) {
      const date = addIsoDays(startDate, offset);
      const raw = entry.byDate.get(date);
      if (raw && raw.runs > 0) {
        totalRuns += raw.runs;
        totalSuccesses += raw.successes;
        totalCost += raw.cost;
        activeDays += 1;
        days.push({
          date,
          runs: raw.runs,
          successes: raw.successes,
          successRate: raw.successes / raw.runs,
          totalCost: raw.cost,
          costPerRun: raw.cost / raw.runs,
        });
      } else {
        days.push({
          date,
          runs: 0,
          successes: 0,
          successRate: undefined,
          totalCost: 0,
          costPerRun: undefined,
        });
      }
    }

    const meetsDays = historyDays >= settings.minHistoryDays;
    const meetsRuns = totalRuns >= settings.minTotalRuns;
    const eligible = meetsDays && meetsRuns;
    let insufficientReason: string | undefined;
    if (!meetsDays && !meetsRuns) {
      insufficientReason = `${historyDays}d history (${settings.minHistoryDays}d needed) and ${totalRuns} runs (${settings.minTotalRuns} needed)`;
    } else if (!meetsDays) {
      insufficientReason = `${historyDays}d history (${settings.minHistoryDays}d needed)`;
    } else if (!meetsRuns) {
      insufficientReason = `${totalRuns} runs (${settings.minTotalRuns} needed)`;
    }

    seriesList.push({
      pairKey,
      assetId: entry.asset.id,
      assetName: entry.asset.name,
      assetSlug: entry.asset.slug,
      assetType: entry.asset.type,
      model: entry.model,
      startDate,
      endDate,
      historyDays,
      activeDays,
      totalRuns,
      totalSuccesses,
      totalCost,
      costBasis,
      eligible,
      insufficientReason,
      days,
    });
  }

  return seriesList.sort(
    (a, b) =>
      b.totalRuns - a.totalRuns ||
      a.assetName.localeCompare(b.assetName) ||
      a.model.localeCompare(b.model),
  );
}
