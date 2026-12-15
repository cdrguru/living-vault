import { describe, expect, it } from "vitest";

import { addIsoDays } from "./prepare";
import { fitAndForecast, type SmoothingObservation } from "./smoothing";

function makeObs(
  values: (number | undefined)[],
  weights?: number[],
  startDate = "2026-01-01",
): SmoothingObservation[] {
  return values.map((value, idx) => ({
    date: addIsoDays(startDate, idx),
    value,
    weight: weights ? weights[idx] : value === undefined ? 0 : 20,
  }));
}

/** Deterministic PRNG for noisy synthetic series (no Math.random flakiness). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("fitAndForecast smoothing math", () => {
  it("recovers a flat series with near-zero trend", () => {
    const obs = makeObs(Array.from({ length: 30 }, () => 0.88));
    const res = fitAndForecast(obs, {
      volumeWeighted: true,
      clampMin: 0,
      clampMax: 1,
    });

    expect(res.method).toBe("holt");
    expect(Math.abs(res.dailyTrend)).toBeLessThan(0.001);
    expect(res.forecast).toHaveLength(30);
    expect(res.forecast[29].point).toBeCloseTo(0.88, 2);
  });

  it("recovers a known rising linear trend within tolerance", () => {
    const slope = 0.004; // +0.004/day -> +0.12 over 30 days
    const obs = makeObs(
      Array.from({ length: 30 }, (_, t) => 0.5 + slope * t),
    );
    const res = fitAndForecast(obs, {
      volumeWeighted: false,
      clampMin: 0,
      clampMax: 1,
    });

    expect(res.dailyTrend).toBeGreaterThan(slope - 0.001);
    expect(res.dailyTrend).toBeLessThan(slope + 0.001);
    const expectedDay30 = 0.5 + slope * (29 + 30);
    expect(res.forecast[29].point).toBeCloseTo(expectedDay30, 2);
  });

  it("recovers a known falling linear trend and clamps success rate to [0, 1]", () => {
    const slope = -0.006;
    const obs = makeObs(
      Array.from({ length: 30 }, (_, t) => 0.98 + slope * t),
    );
    const res = fitAndForecast(obs, {
      volumeWeighted: true,
      clampMin: 0,
      clampMax: 1,
    });

    expect(res.dailyTrend).toBeCloseTo(slope, 3);
    const expectedDay10 = 0.98 + slope * (29 + 10);
    expect(res.forecast[9].point).toBeCloseTo(expectedDay10, 2);
    for (const pt of res.forecast) {
      expect(pt.point).toBeGreaterThanOrEqual(0);
      expect(pt.point).toBeLessThanOrEqual(1);
      expect(pt.lower80).toBeGreaterThanOrEqual(0);
      expect(pt.upper80).toBeLessThanOrEqual(1);
      expect(pt.lower80).toBeLessThanOrEqual(pt.point);
      expect(pt.upper80).toBeGreaterThanOrEqual(pt.point);
    }
  });

  it("recovers the underlying trend on a noisy declining series and produces widening 80% bands", () => {
    const rand = mulberry32(20261215);
    const trueSlope = -0.003;
    const values = Array.from({ length: 45 }, (_, t) => {
      const noise = (rand() - 0.5) * 0.04; // +/- 2pp noise
      return Math.min(1, Math.max(0, 0.94 + trueSlope * t + noise));
    });
    const res = fitAndForecast(makeObs(values), {
      volumeWeighted: true,
      clampMin: 0,
      clampMax: 1,
    });

    expect(res.dailyTrend).toBeLessThan(-0.001);
    expect(res.dailyTrend).toBeGreaterThan(-0.006);
    expect(res.residualStd).toBeGreaterThan(0);
    // 80% prediction interval widens as horizon grows.
    const width1 = res.forecast[0].upper80 - res.forecast[0].lower80;
    const width30 = res.forecast[29].upper80 - res.forecast[29].lower80;
    expect(width30).toBeGreaterThan(width1);
  });

  it("activates Holt-Winters period-7 seasonality at 8+ weeks and recovers the weekly pattern", () => {
    const weeklyPattern = [0.06, 0.04, 0.02, 0.0, -0.02, -0.05, -0.05];
    const slope = 0.001;
    // 63 days = 9 full weeks (>= 56 days)
    const values = Array.from(
      { length: 63 },
      (_, t) => 0.72 + slope * t + weeklyPattern[t % 7],
    );
    const res = fitAndForecast(makeObs(values), {
      volumeWeighted: false,
      clampMin: 0,
      clampMax: 1,
    });

    expect(res.method).toBe("holt-winters");
    expect(res.gamma).not.toBeNull();
    expect(res.dailyTrend).toBeCloseTo(slope, 3);

    // Check first forecast week matches the planted day-of-week cycle closely.
    for (let h = 1; h <= 7; h += 1) {
      const targetT = 62 + h;
      const expected = 0.72 + slope * targetT + weeklyPattern[targetT % 7];
      expect(res.forecast[h - 1].point).toBeCloseTo(expected, 2);
    }
  });

  it("prevents a low-volume outlier day from swinging a volume-weighted success-rate trend", () => {
    // 29 steady high-volume days at 0.95 (50 runs/day), then 1 thin day (1 run) at 0.0.
    const values = [...Array.from({ length: 29 }, () => 0.95), 0.0];
    const weights = [...Array.from({ length: 29 }, () => 50), 1];
    const obs = makeObs(values, weights);

    const weighted = fitAndForecast(obs, {
      volumeWeighted: true,
      clampMin: 0,
      clampMax: 1,
    });
    const unweighted = fitAndForecast(obs, {
      volumeWeighted: false,
      clampMin: 0,
      clampMax: 1,
    });

    // Weighted level stays close to 0.95; unweighted drops far more.
    expect(weighted.currentLevel).toBeGreaterThan(0.9);
    expect(weighted.forecast[29].point).toBeGreaterThan(0.85);
    expect(weighted.currentLevel).toBeGreaterThan(unweighted.currentLevel);
  });

  it("handles zero-run gap days explicitly without interpolating observations", () => {
    const slope = -0.004;
    const values: (number | undefined)[] = Array.from({ length: 30 }, (_, t) =>
      t % 3 === 1 ? undefined : 0.95 + slope * t,
    );
    const res = fitAndForecast(makeObs(values), {
      volumeWeighted: true,
      clampMin: 0,
      clampMax: 1,
    });

    // Fitted points only exist on active (non-gap) days.
    const activeCount = values.filter((v) => v !== undefined).length;
    expect(res.fitted).toHaveLength(activeCount);
    expect(res.dailyTrend).toBeCloseTo(slope, 3);
  });
});
