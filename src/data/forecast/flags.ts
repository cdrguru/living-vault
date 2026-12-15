import {
  DEFAULT_FORECAST_SETTINGS,
  type EarlyWarningFlag,
  type ForecastSettings,
  type MetricForecast,
  type PairForecast,
  type SuggestedActionLabel,
} from "./types";

const pct = (value: number): string => `${Math.round(value * 100)}%`;
const pp = (value: number): string => `${Math.round(value * 100)} percentage points`;

/**
 * Evaluate early-warning rules for one forecasted (asset, model) pair.
 * Read-only recommendation labels only; Living Vault never edits, retires, or
 * reroutes assets itself.
 *
 * Rules:
 * - "trending-down": forecast success rate falls below successRateThreshold
 *   (default 0.80) within the horizon, OR trend < 0 and projected 30-day drop
 *   exceeds maxSuccessDrop (default 0.10 = 10pp).
 * - "cost-rising": forecast cost per run rises more than costRiseThreshold
 *   (default 0.25 = 25%) over 30 days.
 */
export function evaluatePairFlags(
  successForecast: MetricForecast | null,
  costPerRunForecast: MetricForecast | null,
  settings: ForecastSettings = DEFAULT_FORECAST_SETTINGS,
  hasHealthierAlternativeModel = false,
): EarlyWarningFlag[] {
  const flags: EarlyWarningFlag[] = [];

  if (successForecast && successForecast.forecast.length > 0) {
    const start = successForecast.currentLevel;
    const end = successForecast.forecast[successForecast.forecast.length - 1].point;
    const projectedDrop = start - end;
    const crossingPoint = successForecast.forecast.find(
      (pt) => pt.point < settings.successRateThreshold,
    );
    const crossesThreshold = Boolean(crossingPoint);
    const steepNegativeDrop =
      successForecast.dailyTrend < 0 && projectedDrop > settings.maxSuccessDrop;

    if (crossesThreshold || steepNegativeDrop) {
      const reasons: string[] = [];
      if (crossesThreshold && crossingPoint) {
        reasons.push(
          `Forecast success rate crosses below ${pct(settings.successRateThreshold)} on day ${crossingPoint.horizon} (from ${pct(start)} to ${pct(end)} over ${settings.horizonDays} days).`,
        );
      }
      if (steepNegativeDrop) {
        reasons.push(
          `Negative trend projects a ${pp(projectedDrop)} drop over ${settings.horizonDays} days (${pct(start)} to ${pct(end)}).`,
        );
      }

      let suggestedAction: SuggestedActionLabel;
      if (hasHealthierAlternativeModel) {
        suggestedAction = "consider reroute";
      } else if (end < 0.6 || (start < settings.successRateThreshold && successForecast.dailyTrend < 0)) {
        suggestedAction = "consider retire";
      } else {
        suggestedAction = "review";
      }

      flags.push({
        kind: "trending-down",
        severity: crossesThreshold ? "high" : "medium",
        reason: reasons.join(" "),
        suggestedAction,
        crossingDay: crossingPoint?.horizon,
      });
    }
  }

  if (
    costPerRunForecast &&
    costPerRunForecast.forecast.length > 0 &&
    costPerRunForecast.currentLevel > 0
  ) {
    const startCost = costPerRunForecast.currentLevel;
    const endCost =
      costPerRunForecast.forecast[costPerRunForecast.forecast.length - 1].point;
    const riseFraction = (endCost - startCost) / startCost;

    if (riseFraction > settings.costRiseThreshold) {
      flags.push({
        kind: "cost-rising",
        severity: riseFraction > settings.costRiseThreshold * 2 ? "high" : "medium",
        reason: `Forecast cost per run rises ${pct(riseFraction)} over ${settings.horizonDays} days ($${startCost.toFixed(4)} to $${endCost.toFixed(4)}), above the ${pct(settings.costRiseThreshold)} alert threshold.`,
        suggestedAction: hasHealthierAlternativeModel
          ? "consider reroute"
          : "review",
      });
    }
  }

  return flags;
}

/**
 * Re-evaluate suggested actions across sibling models of the same asset so
 * pairs with a healthy alternative model suggest "consider reroute".
 */
export function attachAlternativeModelHints(
  forecasts: PairForecast[],
  settings: ForecastSettings = DEFAULT_FORECAST_SETTINGS,
): PairForecast[] {
  // Assets that have at least one forecasted model staying above the success
  // threshold with non-declining performance.
  const healthyModelsByAsset = new Map<string, Set<string>>();
  for (const pf of forecasts) {
    if (pf.status !== "forecasted" || !pf.successRateForecast) continue;
    const end = pf.forecastSuccessRate30d ?? 0;
    const minForecast = Math.min(
      ...pf.successRateForecast.forecast.map((pt) => pt.point),
    );
    if (
      minForecast >= settings.successRateThreshold &&
      end >= settings.successRateThreshold &&
      (pf.costPerRunChangePct === null ||
        pf.costPerRunChangePct <= settings.costRiseThreshold)
    ) {
      const set = healthyModelsByAsset.get(pf.series.assetId) ?? new Set();
      set.add(pf.series.model);
      healthyModelsByAsset.set(pf.series.assetId, set);
    }
  }

  return forecasts.map((pf) => {
    if (pf.status !== "forecasted") return pf;
    const siblings = healthyModelsByAsset.get(pf.series.assetId);
    const hasAlt = Boolean(
      siblings && [...siblings].some((m) => m !== pf.series.model),
    );
    const flags = evaluatePairFlags(
      pf.successRateForecast,
      pf.costPerRunForecast,
      settings,
      hasAlt,
    );
    return { ...pf, flags };
  });
}
