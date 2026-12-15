import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Line,
  LineChart,
  ReferenceLine,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

import {
  buildPairForecasts,
  buildWalkForwardSnapshots,
  createForecastSnapshot,
  evaluateForecastSnapshots,
  loadSavedForecastSnapshots,
  upsertDailyForecastSnapshot,
  utilizationDates,
  type EarlyWarningFlag,
  type EvalHorizon,
  type ForecastSettings,
  type ForecastSnapshot,
  type PairForecast,
} from "@/data";
import { useVault } from "@/dashboard/VaultContext";
import { ChartFrame } from "@/dashboard/components/Charts";
import { DataTable } from "@/dashboard/components/DataTable";
import { EmptyState } from "@/dashboard/components/EmptyState";
import { KpiCard } from "@/dashboard/components/KpiCard";
import { Panel } from "@/dashboard/components/Panel";
import {
  Pill,
  type PillSeverity,
  type PillTone,
} from "@/dashboard/components/Pill";
import { Skeleton, SkeletonKpiRow } from "@/dashboard/components/Skeleton";
import {
  formatCurrencyPrecise,
  formatDate,
  formatNumber,
  formatPercent,
} from "@/dashboard/format";
import {
  FORECAST_SETTINGS_EVENT,
  getForecastSettings,
} from "@/dashboard/settings/preferences";
import { useChartTheme } from "@/dashboard/useChartTheme";

type ChartMetric = "successRate" | "costPerRun" | "dailyCost";

const HORIZONS: readonly EvalHorizon[] = [7, 14, 30];

const rise = (ms: number): CSSProperties =>
  ({ ["--rise-delay"]: `${ms}ms` }) as CSSProperties;

const tooltipStyle = {
  background: "var(--surface-raised)",
  border: "1px solid var(--border)",
  borderRadius: 8,
  color: "var(--fg)",
};

function flagBadge(flag: EarlyWarningFlag): {
  label: string;
  tone: PillTone;
  severity: PillSeverity;
} {
  if (flag.kind === "trending-down") {
    return {
      label: "Trending down",
      tone: flag.severity === "high" ? "red" : "amber",
      severity: flag.severity === "high" ? "danger" : "warn",
    };
  }
  return {
    label: "Cost rising",
    tone: flag.severity === "high" ? "red" : "amber",
    severity: flag.severity === "high" ? "danger" : "warn",
  };
}

function formatSignedPercent(fraction: number | null): string {
  if (fraction === null || !Number.isFinite(fraction)) return "-";
  const rounded = Math.round(fraction * 100);
  return `${rounded > 0 ? "+" : ""}${rounded}%`;
}

function formatMae(value: number | null, isRate: boolean): string {
  if (value === null || !Number.isFinite(value)) return "-";
  return isRate ? `${(value * 100).toFixed(1)}pp` : formatCurrencyPrecise(value);
}

interface PairChartDatum {
  date: string;
  actual?: number;
  forecast?: number;
  bandBase?: number;
  bandRange?: number;
  lower80?: number;
  upper80?: number;
  pastForecast?: number;
}

function buildPairChartData(
  pair: PairForecast,
  metric: ChartMetric,
  pastSnapshot: ForecastSnapshot | null,
): PairChartDatum[] {
  const byDate = new Map<string, PairChartDatum>();
  const ensure = (date: string): PairChartDatum => {
    let row = byDate.get(date);
    if (!row) {
      row = { date };
      byDate.set(date, row);
    }
    return row;
  };

  for (const day of pair.series.days) {
    const row = ensure(day.date);
    if (metric === "successRate") {
      row.actual = day.successRate;
    } else if (metric === "costPerRun") {
      row.actual = pair.series.costBasis !== "none" ? day.costPerRun : undefined;
    } else {
      row.actual = pair.series.costBasis !== "none" ? day.totalCost : undefined;
    }
  }

  const activeForecast =
    metric === "successRate"
      ? pair.successRateForecast
      : metric === "costPerRun"
        ? pair.costPerRunForecast
        : pair.dailyCostForecast;

  if (activeForecast) {
    for (const pt of activeForecast.forecast) {
      const row = ensure(pt.date);
      row.forecast = pt.point;
      row.lower80 = pt.lower80;
      row.upper80 = pt.upper80;
      row.bandBase = pt.lower80;
      row.bandRange = Math.max(0, pt.upper80 - pt.lower80);
    }
  }

  if (pastSnapshot && metric !== "dailyCost") {
    const entry = pastSnapshot.entries.find(
      (e) => e.pairKey === pair.series.pairKey,
    );
    const pts =
      metric === "successRate" ? entry?.successRate : entry?.costPerRun;
    if (pts) {
      for (const pt of pts) {
        const row = ensure(pt.date);
        row.pastForecast = pt.point;
      }
    }
  }

  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export function ForecastsPage() {
  const { dataset, filteredAssets, loading, getAllHarnessUsage } = useVault();
  const theme = useChartTheme();

  const [settings, setSettings] = useState<ForecastSettings>(() =>
    getForecastSettings(),
  );
  const [selectedPairKey, setSelectedPairKey] = useState<string | null>(null);
  const [chartMetric, setChartMetric] = useState<ChartMetric>("successRate");
  const [selectedSnapshotDate, setSelectedSnapshotDate] = useState<string>("");
  const [includeReplay, setIncludeReplay] = useState(true);
  const [savedSnapshots, setSavedSnapshots] = useState<ForecastSnapshot[]>(() =>
    loadSavedForecastSnapshots(),
  );

  // Resync if the user edits forecast settings in /settings.
  useEffect(() => {
    const onSettingsChange = () => setSettings(getForecastSettings());
    window.addEventListener(FORECAST_SETTINGS_EVENT, onSettingsChange);
    return () =>
      window.removeEventListener(FORECAST_SETTINGS_EVENT, onSettingsChange);
  }, []);

  const allHarnessUsage = useMemo(
    () => (dataset ? getAllHarnessUsage() : []),
    [dataset, getAllHarnessUsage],
  );

  // Full dataset forecasts drive daily snapshots and accuracy tracking; table
  // rows respect global catalog filters (filteredAssets).
  const fullForecasts = useMemo(
    () =>
      dataset
        ? buildPairForecasts(dataset, allHarnessUsage, { settings })
        : [],
    [dataset, allHarnessUsage, settings],
  );

  const visibleAssetIds = useMemo(
    () => new Set(filteredAssets.map((a) => a.id)),
    [filteredAssets],
  );

  const forecasts = useMemo(
    () => fullForecasts.filter((pf) => visibleAssetIds.has(pf.series.assetId)),
    [fullForecasts, visibleAssetIds],
  );

  const latestDataDate = useMemo(() => {
    if (!dataset) return null;
    const dates = utilizationDates(dataset);
    return dates.length > 0 ? dates[dates.length - 1] : null;
  }, [dataset]);

  // Automatically record one daily snapshot keyed by the latest utilization date.
  useEffect(() => {
    if (!latestDataDate || fullForecasts.length === 0) return;
    const snap = createForecastSnapshot(fullForecasts, latestDataDate, "saved");
    if (snap.entries.length === 0) return;
    const updated = upsertDailyForecastSnapshot(snap);
    setSavedSnapshots(updated);
  }, [fullForecasts, latestDataDate]);

  const replaySnapshots = useMemo(() => {
    if (!dataset || !includeReplay) return [];
    return buildWalkForwardSnapshots(
      dataset,
      allHarnessUsage,
      buildPairForecasts,
      settings,
      14,
    );
  }, [dataset, allHarnessUsage, settings, includeReplay]);

  // Combine saved daily snapshots with optional out-of-sample walk-forward
  // replay snapshots (saved snapshots win if both share a date).
  const activeSnapshots = useMemo(() => {
    const byDate = new Map<string, ForecastSnapshot>();
    for (const s of replaySnapshots) byDate.set(s.createdDate, s);
    for (const s of savedSnapshots) byDate.set(s.createdDate, s);
    return [...byDate.values()].sort((a, b) =>
      a.createdDate.localeCompare(b.createdDate),
    );
  }, [replaySnapshots, savedSnapshots]);

  const accuracyReport = useMemo(
    () =>
      evaluateForecastSnapshots(
        activeSnapshots,
        fullForecasts.map((pf) => pf.series),
      ),
    [activeSnapshots, fullForecasts],
  );

  const forecastedPairs = useMemo(
    () => forecasts.filter((pf) => pf.status === "forecasted"),
    [forecasts],
  );
  const insufficientPairs = useMemo(
    () => forecasts.filter((pf) => pf.status === "insufficient-data"),
    [forecasts],
  );
  const flaggedPairs = useMemo(
    () => forecastedPairs.filter((pf) => pf.flags.length > 0),
    [forecastedPairs],
  );

  const selectedPair = useMemo(() => {
    if (selectedPairKey) {
      const found = forecastedPairs.find(
        (pf) => pf.series.pairKey === selectedPairKey,
      );
      if (found) return found;
    }
    return forecastedPairs[0] ?? null;
  }, [forecastedPairs, selectedPairKey]);

  const pastSnapshotsForSelected = useMemo(() => {
    if (!selectedPair) return [];
    return activeSnapshots.filter(
      (snap) =>
        snap.createdDate < selectedPair.series.endDate &&
        snap.entries.some((e) => e.pairKey === selectedPair.series.pairKey),
    );
  }, [activeSnapshots, selectedPair]);

  const overlaySnapshot = useMemo(() => {
    if (pastSnapshotsForSelected.length === 0) return null;
    if (selectedSnapshotDate) {
      const match = pastSnapshotsForSelected.find(
        (s) => s.createdDate === selectedSnapshotDate,
      );
      if (match) return match;
    }
    return pastSnapshotsForSelected[pastSnapshotsForSelected.length - 1];
  }, [pastSnapshotsForSelected, selectedSnapshotDate]);

  const chartData = useMemo(
    () =>
      selectedPair
        ? buildPairChartData(selectedPair, chartMetric, overlaySnapshot)
        : [],
    [selectedPair, chartMetric, overlaySnapshot],
  );

  if (loading || !dataset) {
    return (
      <div className="space-y-4">
        <SkeletonKpiRow />
        <Skeleton className="h-72 w-full rounded-xl" />
      </div>
    );
  }

  const costBasis = forecastedPairs[0]?.series.costBasis ?? "none";
  const overall30Sr = accuracyReport.overallSuccessRate[30];
  const overall30Cost = accuracyReport.overallCostPerRun[30];

  return (
    <div className="space-y-4">
      <section
        className="grid grid-cols-2 gap-4 lg:grid-cols-4"
        data-rise
        style={rise(0)}
      >
        <KpiCard
          detail={`${formatNumber(insufficientPairs.length)} marked insufficient data`}
          info="forecasts.summary"
          label="Forecasted pairs"
          value={formatNumber(forecastedPairs.length)}
        />
        <KpiCard
          detail="trending down or cost rising"
          info="forecasts.flags"
          label="Early-warning flags"
          tone={flaggedPairs.length > 0 ? "warn" : "good"}
          value={formatNumber(flaggedPairs.length)}
        />
        <KpiCard
          detail={
            overall30Sr.coverage80 !== null
              ? `${formatPercent(overall30Sr.coverage80)} inside 80% band`
              : "awaiting aged snapshots"
          }
          info="forecasts.accuracy"
          label="30d success MAE"
          value={formatMae(overall30Sr.mae, true)}
        />
        <KpiCard
          detail={
            costBasis === "allocated"
              ? "allocated from daily harness spend"
              : costBasis === "direct"
                ? "direct per-asset cost logs"
                : "no cost logs available"
          }
          info="forecasts.accuracy"
          label="30d cost/run MAE"
          value={formatMae(overall30Cost.mae, false)}
        />
      </section>

      <div
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-info/30 bg-info-surface px-3 py-2 text-xs text-info-fg"
        data-rise
        style={rise(40)}
      >
        <div className="flex flex-wrap items-center gap-2">
          <Pill severity="info" tone="blue">
            recommendations only
          </Pill>
          <span>
            Forecasts and flags are advisory only. Living Vault never edits,
            retires, or reroutes assets automatically.
            {costBasis === "allocated"
              ? " Cost per run is allocated from daily harness token spend at list prices."
              : ""}
          </span>
        </div>
        <Link
          className="font-medium text-accent-strong underline-offset-2 hover:underline"
          to="/settings#preferences"
        >
          Tune thresholds & smoothing
        </Link>
      </div>

      {/* Summary table: flagged pairs sorted first, insufficient data marked explicitly. */}
      <div data-rise style={rise(80)}>
        <Panel
          action={
            <span className="eyebrow">
              {formatNumber(flaggedPairs.length)} flagged,{" "}
              {formatNumber(forecasts.length)} total pairs
            </span>
          }
          info="forecasts.summary"
          title="30-day pair forecasts"
        >
          {forecasts.length === 0 ? (
            <EmptyState>
              No asset-and-model usage pairs found for the current filters.
            </EmptyState>
          ) : (
            <DataTable
              caption="Skill and model pair 30-day forecasts, sorted with flagged pairs first"
              minWidth={960}
              stickyFirstColumn
            >
              <thead>
                <tr>
                  <th scope="col">Pair</th>
                  <th scope="col">Current success</th>
                  <th scope="col">30d forecast</th>
                  <th scope="col">Cost/run trend</th>
                  <th scope="col">Flag & action</th>
                  <th scope="col">Forecast accuracy</th>
                </tr>
              </thead>
              <tbody>
                {forecasts.map((pf) => {
                  const pairAccuracy = accuracyReport.byPair.get(
                    pf.series.pairKey,
                  );
                  const isSelected =
                    selectedPair?.series.pairKey === pf.series.pairKey;
                  const lastBand =
                    pf.successRateForecast?.forecast[
                      pf.successRateForecast.forecast.length - 1
                    ];

                  return (
                    <tr
                      className={isSelected ? "bg-accent/10" : undefined}
                      key={pf.series.pairKey}
                    >
                      <td>
                        <div className="flex flex-col gap-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {pf.status === "forecasted" ? (
                              <button
                                aria-pressed={isSelected}
                                className="text-left font-medium text-fg underline-offset-2 hover:text-accent hover:underline focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                                onClick={() => {
                                  setSelectedPairKey(pf.series.pairKey);
                                  setSelectedSnapshotDate("");
                                }}
                                type="button"
                              >
                                {pf.series.assetName}
                              </button>
                            ) : (
                              <Link
                                className="font-medium text-fg underline-offset-2 hover:text-accent hover:underline"
                                to={`/asset/${pf.series.assetId}`}
                              >
                                {pf.series.assetName}
                              </Link>
                            )}
                            <Pill tone="slate">{pf.series.assetType}</Pill>
                          </div>
                          <div className="font-mono text-xs text-subtle">
                            {pf.series.model} ({formatNumber(pf.series.totalRuns)}{" "}
                            runs, {pf.series.historyDays}d)
                          </div>
                        </div>
                      </td>

                      <td className="font-mono tabular-nums text-fg">
                        {pf.currentSuccessRate !== null
                          ? formatPercent(pf.currentSuccessRate)
                          : "-"}
                      </td>

                      <td className="font-mono tabular-nums">
                        {pf.status === "insufficient-data" ? (
                          <div className="flex flex-col gap-0.5">
                            <Pill severity="neutral" tone="slate">
                              Insufficient data
                            </Pill>
                            <span className="font-sans text-xs text-subtle">
                              {pf.series.insufficientReason}
                            </span>
                          </div>
                        ) : (
                          <div className="flex flex-col gap-0.5">
                            <span className="font-semibold text-fg">
                              {pf.forecastSuccessRate30d !== null
                                ? formatPercent(pf.forecastSuccessRate30d)
                                : "-"}
                            </span>
                            {lastBand && (
                              <span className="text-xs text-subtle">
                                80%: {formatPercent(lastBand.lower80)} to{" "}
                                {formatPercent(lastBand.upper80)}
                              </span>
                            )}
                          </div>
                        )}
                      </td>

                      <td className="font-mono tabular-nums">
                        {pf.status === "insufficient-data" ||
                        pf.currentCostPerRun === null ? (
                          <span className="text-subtle">-</span>
                        ) : (
                          <div className="flex flex-col gap-0.5">
                            <span
                              className={
                                (pf.costPerRunChangePct ?? 0) >
                                settings.costRiseThreshold
                                  ? "font-semibold text-danger-fg"
                                  : "text-fg"
                              }
                            >
                              {formatSignedPercent(pf.costPerRunChangePct)}
                            </span>
                            <span className="text-xs text-subtle">
                              {formatCurrencyPrecise(pf.currentCostPerRun)} to{" "}
                              {pf.forecastCostPerRun30d !== null
                                ? formatCurrencyPrecise(pf.forecastCostPerRun30d)
                                : "-"}
                            </span>
                          </div>
                        )}
                      </td>

                      <td>
                        {pf.status === "insufficient-data" ? (
                          <span className="text-xs text-subtle">Skipped</span>
                        ) : pf.flags.length === 0 ? (
                          <Pill severity="good" tone="green">
                            Steady
                          </Pill>
                        ) : (
                          <div className="flex flex-col gap-1">
                            {pf.flags.map((flag) => {
                              const badge = flagBadge(flag);
                              return (
                                <div
                                  className="flex flex-wrap items-center gap-1.5"
                                  key={flag.kind}
                                >
                                  <Pill
                                    severity={badge.severity}
                                    tone={badge.tone}
                                  >
                                    {badge.label}
                                  </Pill>
                                  <Pill tone="blue">{flag.suggestedAction}</Pill>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </td>

                      <td className="font-mono text-xs tabular-nums text-muted">
                        {pairAccuracy &&
                        pairAccuracy.overallSuccessMae !== null ? (
                          <div className="flex flex-col gap-0.5">
                            <span>
                              MAE {formatMae(pairAccuracy.overallSuccessMae, true)}
                            </span>
                            <span>
                              80% cov:{" "}
                              {pairAccuracy.overallSuccessCoverage80 !== null
                                ? formatPercent(
                                    pairAccuracy.overallSuccessCoverage80,
                                  )
                                : "-"}
                            </span>
                          </div>
                        ) : (
                          <span className="text-subtle">No actuals yet</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </DataTable>
          )}
        </Panel>
      </div>

      {/* Per-pair view: history line, 30-day forecast line, shaded 80% band, past forecast overlay. */}
      {selectedPair && (
        <div data-rise style={rise(140)}>
          <Panel
            action={
              <div className="flex flex-wrap items-center gap-2">
                <div
                  aria-label="Forecast metric"
                  className="inline-flex rounded-md border border-border-strong p-0.5 text-xs"
                  role="group"
                >
                  {(
                    [
                      { key: "successRate", label: "Success rate" },
                      { key: "costPerRun", label: "Cost / run" },
                      { key: "dailyCost", label: "Daily cost" },
                    ] as const
                  ).map((opt) => (
                    <button
                      aria-pressed={chartMetric === opt.key}
                      className={`rounded px-2.5 py-1 ${
                        chartMetric === opt.key
                          ? "bg-accent/15 font-medium text-fg"
                          : "text-muted hover:text-fg"
                      }`}
                      key={opt.key}
                      onClick={() => setChartMetric(opt.key)}
                      type="button"
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
                {pastSnapshotsForSelected.length > 0 &&
                  chartMetric !== "dailyCost" && (
                    <select
                      aria-label="Overlay past forecast snapshot"
                      className="rounded-md border border-border-strong bg-surface-raised px-2 py-1 text-xs text-fg"
                      onChange={(e) => setSelectedSnapshotDate(e.target.value)}
                      value={overlaySnapshot?.createdDate ?? ""}
                    >
                      {pastSnapshotsForSelected.map((snap) => (
                        <option key={snap.createdDate} value={snap.createdDate}>
                          Past forecast: {snap.createdDate} ({snap.source})
                        </option>
                      ))}
                    </select>
                  )}
              </div>
            }
            info="forecasts.chart"
            title={`Pair forecast: ${selectedPair.series.assetName} on ${selectedPair.series.model}`}
          >
            <div className="mb-3 flex flex-wrap items-center gap-3 text-xs text-subtle">
              <span>
                Method:{" "}
                <strong className="text-fg">
                  {selectedPair.successRateForecast?.method === "holt-winters"
                    ? "Holt-Winters (period 7)"
                    : "Holt linear smoothing"}
                </strong>
              </span>
              {selectedPair.successRateForecast && (
                <span>
                  alpha={selectedPair.successRateForecast.alpha}, beta=
                  {selectedPair.successRateForecast.beta}
                  {selectedPair.successRateForecast.gamma !== null
                    ? `, gamma=${selectedPair.successRateForecast.gamma}`
                    : ""}
                </span>
              )}
              <span>
                History: {formatDate(selectedPair.series.startDate)} to{" "}
                {formatDate(selectedPair.series.endDate)} (
                {selectedPair.series.activeDays} active days /{" "}
                {selectedPair.series.historyDays} calendar days)
              </span>
              <Link
                className="font-medium text-accent-strong hover:underline"
                to={`/asset/${selectedPair.series.assetId}`}
              >
                Open asset detail
              </Link>
            </div>

            {selectedPair.flags.length > 0 && (
              <div className="mb-3 space-y-1.5">
                {selectedPair.flags.map((flag) => {
                  const badge = flagBadge(flag);
                  return (
                    <div
                      className="flex flex-wrap items-center gap-2 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2 text-xs text-warning-fg"
                      key={flag.kind}
                    >
                      <Pill severity={badge.severity} tone={badge.tone}>
                        {badge.label}
                      </Pill>
                      <Pill tone="blue">{flag.suggestedAction}</Pill>
                      <span>{flag.reason}</span>
                    </div>
                  );
                })}
              </div>
            )}

            <ChartFrame className="h-72">
              {({ width, height }) => (
                <ComposedChart
                  data={chartData}
                  height={height}
                  margin={{ top: 12, right: 16, bottom: 0, left: 8 }}
                  width={width}
                >
                  <CartesianGrid stroke={theme.grid} strokeDasharray="3 3" />
                  <XAxis
                    dataKey="date"
                    minTickGap={28}
                    stroke={theme.grid}
                    tick={{ fontSize: 11, fill: theme.axis }}
                  />
                  <YAxis
                    domain={chartMetric === "successRate" ? [0, 1] : ["auto", "auto"]}
                    stroke={theme.grid}
                    tick={{ fontSize: 11, fill: theme.axis }}
                    tickFormatter={(v: number) =>
                      chartMetric === "successRate"
                        ? `${Math.round(v * 100)}%`
                        : `$${v.toFixed(3)}`
                    }
                  />
                  <Tooltip
                    contentStyle={tooltipStyle}
                    formatter={(value: unknown, name: unknown) => {
                      if (typeof value !== "number") return ["-", String(name)];
                      if (name === "bandBase" || name === "bandRange") {
                        return [null, null];
                      }
                      const formatted =
                        chartMetric === "successRate"
                          ? formatPercent(value)
                          : formatCurrencyPrecise(value);
                      return [formatted, String(name)];
                    }}
                  />
                  {chartMetric === "successRate" && (
                    <ReferenceLine
                      stroke="var(--danger)"
                      strokeDasharray="4 4"
                      y={settings.successRateThreshold}
                    />
                  )}
                  <Area
                    dataKey="bandBase"
                    fill="transparent"
                    isAnimationActive={false}
                    stackId="band80"
                    stroke="none"
                    type="monotone"
                  />
                  <Area
                    dataKey="bandRange"
                    fill={theme.accent}
                    fillOpacity={0.18}
                    isAnimationActive={false}
                    name="80% band"
                    stackId="band80"
                    stroke="none"
                    type="monotone"
                  />
                  <Line
                    connectNulls={false}
                    dataKey="actual"
                    dot={{ r: 2 }}
                    isAnimationActive={false}
                    name="Actual"
                    stroke="var(--fg)"
                    strokeWidth={2}
                    type="monotone"
                  />
                  <Line
                    dataKey="forecast"
                    dot={false}
                    isAnimationActive={false}
                    name="30d forecast"
                    stroke={theme.accent}
                    strokeDasharray="6 3"
                    strokeWidth={2}
                    type="monotone"
                  />
                  {overlaySnapshot && chartMetric !== "dailyCost" && (
                    <Line
                      dataKey="pastForecast"
                      dot={false}
                      isAnimationActive={false}
                      name={`Past forecast (${overlaySnapshot.createdDate})`}
                      stroke="var(--warning)"
                      strokeDasharray="3 3"
                      strokeWidth={1.75}
                      type="monotone"
                    />
                  )}
                </ComposedChart>
              )}
            </ChartFrame>

            <div className="mt-2 flex flex-wrap gap-4 text-xs text-subtle">
              <span>Solid line: actuals (zero-run gaps uninterpolated)</span>
              <span>Dashed accent: 30-day point forecast + shaded 80% band</span>
              {overlaySnapshot && chartMetric !== "dailyCost" && (
                <span>
                  Dotted amber: past forecast from {overlaySnapshot.createdDate}{" "}
                  overlaid on actuals
                </span>
              )}
            </div>
          </Panel>
        </div>
      )}

      {/* Accuracy panel: overall error at 7/14/30d, worst 5 pairs, error trend over time. */}
      <div data-rise style={rise(200)}>
        <Panel
          action={
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted">
              <input
                checked={includeReplay}
                onChange={(e) => setIncludeReplay(e.target.checked)}
                type="checkbox"
              />
              <span>Include walk-forward replay on history</span>
            </label>
          }
          info="forecasts.accuracy"
          title="Forecast accuracy (forecast vs actuals)"
        >
          <p className="mb-3 text-xs text-subtle">
            Daily snapshots are stored locally ({savedSnapshots.length} saved
            {includeReplay
              ? `, plus ${replaySnapshots.length} out-of-sample walk-forward replay snapshots`
              : ""}
            ). Metrics compare each snapshot against actual active days arriving
            within 7, 14, and 30 days.
          </p>

          <div className="grid gap-4 xl:grid-cols-2">
            <div>
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-subtle">
                Overall error by horizon
              </h3>
              <DataTable
                caption="Overall forecast error at 7, 14, and 30 day horizons"
                minWidth={460}
              >
                <thead>
                  <tr>
                    <th scope="col">Horizon</th>
                    <th scope="col">Success MAE</th>
                    <th scope="col">Success MAPE</th>
                    <th scope="col">Success 80% cov</th>
                    <th scope="col">Cost/run MAE</th>
                    <th scope="col">Cost 80% cov</th>
                  </tr>
                </thead>
                <tbody>
                  {HORIZONS.map((h) => {
                    const sr = accuracyReport.overallSuccessRate[h];
                    const co = accuracyReport.overallCostPerRun[h];
                    return (
                      <tr key={h}>
                        <td className="font-mono font-medium text-fg">
                          {h} days ({sr.evaluatedPoints} pts)
                        </td>
                        <td className="font-mono tabular-nums">
                          {formatMae(sr.mae, true)}
                        </td>
                        <td className="font-mono tabular-nums">
                          {sr.mape !== null ? formatPercent(sr.mape) : "-"}
                        </td>
                        <td className="font-mono tabular-nums">
                          {sr.coverage80 !== null
                            ? formatPercent(sr.coverage80)
                            : "-"}
                        </td>
                        <td className="font-mono tabular-nums">
                          {formatMae(co.mae, false)}
                        </td>
                        <td className="font-mono tabular-nums">
                          {co.coverage80 !== null
                            ? formatPercent(co.coverage80)
                            : "-"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </DataTable>
            </div>

            <div>
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-subtle">
                Worst five pairs (by 30d success MAE)
              </h3>
              {accuracyReport.worstPairs.length === 0 ? (
                <EmptyState>
                  No aged snapshots have matched actuals yet. Enable walk-forward
                  replay or wait for new telemetry days to arrive.
                </EmptyState>
              ) : (
                <DataTable
                  caption="Five pairs with the highest 30-day forecast error"
                  minWidth={420}
                >
                  <thead>
                    <tr>
                      <th scope="col">Pair</th>
                      <th scope="col">Success MAE</th>
                      <th scope="col">MAPE</th>
                      <th scope="col">80% cov</th>
                    </tr>
                  </thead>
                  <tbody>
                    {accuracyReport.worstPairs.map((pair) => (
                      <tr key={pair.pairKey}>
                        <td>
                          <div className="font-medium text-fg">
                            {pair.assetName}
                          </div>
                          <div className="font-mono text-xs text-subtle">
                            {pair.model}
                          </div>
                        </td>
                        <td className="font-mono tabular-nums text-danger-fg">
                          {formatMae(pair.overallSuccessMae, true)}
                        </td>
                        <td className="font-mono tabular-nums text-muted">
                          {pair.overallSuccessMape !== null
                            ? formatPercent(pair.overallSuccessMape)
                            : "-"}
                        </td>
                        <td className="font-mono tabular-nums text-muted">
                          {pair.overallSuccessCoverage80 !== null
                            ? formatPercent(pair.overallSuccessCoverage80)
                            : "-"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </DataTable>
              )}
            </div>
          </div>

          {accuracyReport.errorTrend.length > 0 && (
            <div className="mt-4">
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-subtle">
                Error trend over time (30d success MAE by snapshot date)
              </h3>
              <ChartFrame className="h-52">
                {({ width, height }) => (
                  <LineChart
                    data={accuracyReport.errorTrend}
                    height={height}
                    margin={{ top: 10, right: 16, bottom: 0, left: 8 }}
                    width={width}
                  >
                    <CartesianGrid stroke={theme.grid} strokeDasharray="3 3" />
                    <XAxis
                      dataKey="createdDate"
                      stroke={theme.grid}
                      tick={{ fontSize: 11, fill: theme.axis }}
                    />
                    <YAxis
                      stroke={theme.grid}
                      tick={{ fontSize: 11, fill: theme.axis }}
                      tickFormatter={(v: number) => `${(v * 100).toFixed(0)}pp`}
                    />
                    <Tooltip
                      contentStyle={tooltipStyle}
                      formatter={(value: unknown, name: unknown) => {
                        if (typeof value !== "number") return ["-", String(name)];
                        return [`${(value * 100).toFixed(1)}pp`, String(name)];
                      }}
                    />
                    <Line
                      dataKey="successMae"
                      dot={{ r: 3 }}
                      isAnimationActive={false}
                      name="Success MAE"
                      stroke={theme.accent}
                      strokeWidth={2}
                      type="monotone"
                    />
                  </LineChart>
                )}
              </ChartFrame>
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}
