import { describe, expect, it } from "vitest";

import type {
  AssetRow,
  HarnessUsage,
  TelemetryMeta,
  UtilizationRow,
  VaultDataset,
} from "../types";
import {
  addIsoDays,
  buildPairForecasts,
  createForecastSnapshot,
  DEFAULT_FORECAST_SETTINGS,
  evaluateForecastSnapshots,
  preparePairDailySeries,
} from "./index";

function makeAsset(id: string, name: string): AssetRow {
  return {
    id,
    tenantId: "t",
    type: "skill",
    name,
    slug: id,
    description: "desc",
    body: "body",
    version: "1.0.0",
    status: "active",
    riskLevel: "low",
    maturity: 0.8,
    tier: "custom",
    contentHash: id,
    ownerId: "own-1",
    originId: "org-1",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-06-01T00:00:00Z",
  };
}

function makeDataset(
  assets: AssetRow[],
  utilization: UtilizationRow[],
  trackedCost = true,
): VaultDataset {
  const meta: TelemetryMeta = {
    source: "claude-code",
    generatedAt: "2026-06-01T00:00:00Z",
    windowStart: utilization[0]?.date ?? "2026-01-01",
    windowEnd: utilization[utilization.length - 1]?.date ?? "2026-01-01",
    sessions: 50,
    tracked: {
      invocations: true,
      successes: true,
      errors: true,
      latency: true,
      refusals: false,
      tokens: trackedCost,
      cost: trackedCost,
      model: true,
    },
  };
  return {
    assets,
    assetRevisions: [],
    tags: [],
    origins: [],
    owners: [],
    bundles: [],
    assetTags: [],
    dependencies: [],
    bundleMemberships: [],
    utilization,
    evalResults: [],
    baselines: [],
    interventions: [],
    routingStats: [],
    telemetryMeta: meta,
  };
}

function makeUtilRow(
  assetId: string,
  model: string,
  date: string,
  invocations: number,
  successes: number,
  cost = 0.05 * invocations,
): UtilizationRow {
  return {
    id: `${assetId}:${model}:${date}`,
    tenantId: "t",
    assetId,
    model,
    date,
    invocations,
    successes,
    errors: invocations - successes,
    refusals: 0,
    latencyMs: 800,
    tokens: invocations * 1000,
    cost,
  };
}

describe("pair forecasting pipeline", () => {
  it("flags a pair with a planted declining success rate BEFORE it crosses the 0.80 threshold", () => {
    const asset = makeAsset("skill-declining", "Declining Skill");
    // 25 days: starts at 0.96, drops 0.005/day -> ends at 0.84 (still ABOVE 0.80!).
    // Over the next 30 days, forecast continues down past 0.80 (crossing around day 8).
    const rows: UtilizationRow[] = [];
    for (let t = 0; t < 25; t += 1) {
      const rate = 0.96 - 0.005 * t;
      const runs = 100;
      const successes = Math.round(runs * rate);
      rows.push(
        makeUtilRow(asset.id, "claude-opus-4-8", addIsoDays("2026-05-01", t), runs, successes),
      );
    }
    const ds = makeDataset([asset], rows);
    const [result] = buildPairForecasts(ds);

    expect(result.status).toBe("forecasted");
    expect(result.currentSuccessRate).toBeGreaterThan(0.8);
    expect(result.forecastSuccessRate30d).toBeLessThan(0.8);

    const downFlag = result.flags.find((f) => f.kind === "trending-down");
    expect(downFlag).toBeDefined();
    expect(downFlag?.crossingDay).toBeDefined();
    expect(downFlag?.crossingDay).toBeLessThanOrEqual(15);
    expect(["review", "consider reroute", "consider retire"]).toContain(
      downFlag?.suggestedAction,
    );
  });

  it("skips pairs with fewer than 14 days of history or fewer than 20 runs and marks them insufficient data", () => {
    const shortHistory = makeAsset("skill-short", "Short History Skill");
    const lowVolume = makeAsset("skill-thin", "Low Volume Skill");
    const eligible = makeAsset("skill-ok", "Eligible Skill");

    const rows: UtilizationRow[] = [];
    // Short history: 10 calendar days, 100 total runs -> skipped.
    for (let t = 0; t < 10; t += 1) {
      rows.push(makeUtilRow(shortHistory.id, "claude-sonnet-4-6", addIsoDays("2026-05-01", t), 10, 9));
    }
    // Low volume: 20 calendar days, only 10 total runs (1 run every other day) -> skipped.
    for (let t = 0; t < 20; t += 2) {
      rows.push(makeUtilRow(lowVolume.id, "claude-sonnet-4-6", addIsoDays("2026-05-01", t), 1, 1));
    }
    // Eligible: 20 calendar days, 40 total runs -> forecasted.
    for (let t = 0; t < 20; t += 1) {
      rows.push(makeUtilRow(eligible.id, "claude-sonnet-4-6", addIsoDays("2026-05-01", t), 2, 2));
    }

    const ds = makeDataset([shortHistory, lowVolume, eligible], rows);
    const results = buildPairForecasts(ds);
    const byId = new Map(results.map((r) => [r.series.assetId, r]));

    expect(byId.get(shortHistory.id)?.status).toBe("insufficient-data");
    expect(byId.get(shortHistory.id)?.successRateForecast).toBeNull();
    expect(byId.get(shortHistory.id)?.series.insufficientReason).toContain("14d");

    expect(byId.get(lowVolume.id)?.status).toBe("insufficient-data");
    expect(byId.get(lowVolume.id)?.successRateForecast).toBeNull();
    expect(byId.get(lowVolume.id)?.series.insufficientReason).toContain("20");

    expect(byId.get(eligible.id)?.status).toBe("forecasted");
    expect(byId.get(eligible.id)?.successRateForecast?.forecast).toHaveLength(30);
  });

  it("fills gap days explicitly with zero runs and undefined success rate", () => {
    const asset = makeAsset("skill-gaps", "Gappy Skill");
    const rows = [
      makeUtilRow(asset.id, "claude-opus-4-8", "2026-05-01", 10, 9),
      makeUtilRow(asset.id, "claude-opus-4-8", "2026-05-15", 15, 14),
    ];
    const ds = makeDataset([asset], rows);
    const [series] = preparePairDailySeries(ds);

    expect(series.historyDays).toBe(15);
    expect(series.activeDays).toBe(2);
    expect(series.days).toHaveLength(15);
    expect(series.days[1].runs).toBe(0);
    expect(series.days[1].successRate).toBeUndefined();
    expect(series.days[1].costPerRun).toBeUndefined();
    expect(series.days[1].totalCost).toBe(0);
  });

  it("flags cost rising when forecast cost per run rises more than 25% over 30 days and suggests reroute if a healthy sibling model exists", () => {
    const asset = makeAsset("skill-costly", "Costly Skill");
    const rows: UtilizationRow[] = [];
    for (let t = 0; t < 25; t += 1) {
      const date = addIsoDays("2026-05-01", t);
      // Opus cost/run climbs steadily from $0.10 to $0.22 (+$0.005/day -> +68% over next 30d).
      const costPerRun = 0.1 + 0.005 * t;
      rows.push(makeUtilRow(asset.id, "claude-opus-4-8", date, 10, 9, costPerRun * 10));
      // Sonnet sibling stays flat and healthy.
      rows.push(makeUtilRow(asset.id, "claude-sonnet-4-6", date, 10, 9, 0.05 * 10));
    }
    const ds = makeDataset([asset], rows);
    const results = buildPairForecasts(ds);
    const opus = results.find((r) => r.series.model === "claude-opus-4-8");
    const sonnet = results.find((r) => r.series.model === "claude-sonnet-4-6");

    // Flagged pair sorts ahead of steady pair.
    expect(results[0].series.model).toBe("claude-opus-4-8");
    const costFlag = opus?.flags.find((f) => f.kind === "cost-rising");
    expect(costFlag).toBeDefined();
    expect(costFlag?.suggestedAction).toBe("consider reroute");
    expect(sonnet?.flags).toHaveLength(0);
  });

  it("allocates daily harness spend honestly when per-asset cost is untracked", () => {
    const asset = makeAsset("skill-alloc", "Allocated Skill");
    const rows: UtilizationRow[] = [];
    const harnessDaily: NonNullable<HarnessUsage["daily"]> = [];
    for (let t = 0; t < 20; t += 1) {
      const date = addIsoDays("2026-05-01", t);
      rows.push(makeUtilRow(asset.id, "claude-opus-4-8", date, 10, 9, 0));
      harnessDaily.push({
        date,
        sessions: 1,
        invocations: 10,
        successes: 9,
        errors: 1,
        latencyMs: 500,
        tokens: 100_000,
      });
    }
    const harnessUsage: HarnessUsage[] = [
      {
        source: "claude-code",
        label: "Claude Code",
        sessions: 20,
        windowStart: "2026-05-01",
        windowEnd: "2026-05-20",
        invocations: 200,
        successes: 180,
        errors: 20,
        latencyMs: 500,
        tokens: 2_000_000,
        cost: 0,
        models: ["claude-opus-4-8"],
        tokensByModel: { "claude-opus-4-8": 2_000_000 },
        daily: harnessDaily,
        tracked: {
          successes: "full",
          errors: "full",
          latency: "full",
          tokens: "full",
          cost: "modeled",
        },
      },
    ];
    const ds = makeDataset([asset], rows, false);
    const [result] = buildPairForecasts(ds, harnessUsage);

    expect(result.series.costBasis).toBe("allocated");
    expect(result.currentCostPerRun).toBeGreaterThan(0);
    expect(result.costPerRunForecast).not.toBeNull();
  });

  it("evaluates forecast snapshots against actuals at 7, 14, and 30-day horizons", () => {
    const asset = makeAsset("skill-eval", "Eval Skill");
    const rows: UtilizationRow[] = [];
    // 60 days of gentle linear decline from 0.95 to 0.77 (-0.003/day).
    for (let t = 0; t < 60; t += 1) {
      const date = addIsoDays("2026-04-01", t);
      const rate = 0.95 - 0.003 * t;
      const runs = 50;
      rows.push(
        makeUtilRow(asset.id, "claude-opus-4-8", date, runs, Math.round(runs * rate), runs * 0.05),
      );
    }
    const ds = makeDataset([asset], rows);
    const cutoff = addIsoDays("2026-04-01", 29); // day 30
    const trainForecasts = buildPairForecasts(ds, [], { asOfDate: cutoff });
    const snapshot = createForecastSnapshot(trainForecasts, cutoff, "saved");
    const fullSeries = preparePairDailySeries(ds);
    const report = evaluateForecastSnapshots([snapshot], fullSeries);

    expect(report.snapshotCount).toBe(1);
    expect(report.evaluatedPairs).toBe(1);
    expect(report.overallSuccessRate[7].evaluatedPoints).toBe(7);
    expect(report.overallSuccessRate[14].evaluatedPoints).toBe(14);
    expect(report.overallSuccessRate[30].evaluatedPoints).toBe(30);
    expect(report.overallSuccessRate[30].mae).toBeLessThan(0.03);
    expect(report.overallSuccessRate[30].mape).toBeLessThan(0.05);
    expect(report.worstPairs).toHaveLength(1);
    expect(report.errorTrend).toHaveLength(1);
  });

  it("respects configurable thresholds without code changes", () => {
    const asset = makeAsset("skill-tune", "Tunable Skill");
    const rows: UtilizationRow[] = [];
    for (let t = 0; t < 25; t += 1) {
      rows.push(makeUtilRow(asset.id, "claude-opus-4-8", addIsoDays("2026-05-01", t), 20, 17)); // flat 85%
    }
    const ds = makeDataset([asset], rows);

    const [atDefault] = buildPairForecasts(ds, [], {
      settings: DEFAULT_FORECAST_SETTINGS,
    });
    const [atStrict] = buildPairForecasts(ds, [], {
      settings: { successRateThreshold: 0.9 },
    });

    expect(atDefault.flags).toHaveLength(0);
    expect(atStrict.flags.some((f) => f.kind === "trending-down")).toBe(true);
  });
});
