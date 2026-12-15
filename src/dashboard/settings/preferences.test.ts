import { describe, expect, it, beforeEach } from "vitest";

import {
  PREF_KEYS,
  getDefaultFilters,
  getDefaultRange,
  getForecastSettings,
  getSidebarStartsCollapsed,
  getTheme,
  resetForecastSettings,
  setDefaultFilters,
  setDefaultRange,
  setForecastSettings,
  setSidebarStartsCollapsed,
  setTheme,
} from "./preferences";
import { DEFAULT_FORECAST_SETTINGS } from "@/data/forecast/types";
import { defaultFilters } from "@/dashboard/filters";

describe("preferences", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove("dark");
  });

  it("round-trips the default range", () => {
    setDefaultRange("90d");
    expect(getDefaultRange()).toBe("90d");
  });

  it("falls back to 30d for a missing or non-persistable range", () => {
    expect(getDefaultRange()).toBe("30d");
    localStorage.setItem(PREF_KEYS.defaultRange, "custom");
    expect(getDefaultRange()).toBe("30d");
    localStorage.setItem(PREF_KEYS.defaultRange, "garbage");
    expect(getDefaultRange()).toBe("30d");
  });

  it("round-trips default filters but never persists the search term", () => {
    setDefaultFilters({ search: "secret", type: "skill", tier: "custom", status: "active", risk: "high" });
    const stored = getDefaultFilters();
    expect(stored.type).toBe("skill");
    expect(stored.risk).toBe("high");
    expect(stored.search).toBe("");
  });

  it("returns the baseline defaults when filters are corrupt", () => {
    localStorage.setItem(PREF_KEYS.defaultFilters, "{not json");
    expect(getDefaultFilters()).toEqual(defaultFilters);
  });

  it("applies the theme to the html element and persists it", () => {
    setTheme("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(getTheme()).toBe("dark");
    setTheme("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(getTheme()).toBe("light");
  });

  it("reads the theme from the html class when nothing is stored", () => {
    document.documentElement.classList.add("dark");
    expect(getTheme()).toBe("dark");
  });

  it("round-trips the initial sidebar state", () => {
    expect(getSidebarStartsCollapsed()).toBe(false);
    setSidebarStartsCollapsed(true);
    expect(getSidebarStartsCollapsed()).toBe(true);
  });

  it("round-trips, clamps, and resets forecast settings", () => {
    expect(getForecastSettings()).toEqual(DEFAULT_FORECAST_SETTINGS);
    setForecastSettings({
      ...DEFAULT_FORECAST_SETTINGS,
      successRateThreshold: 0.85,
      costRiseThreshold: 0.3,
      alphaOverride: 0.4,
    });
    const loaded = getForecastSettings();
    expect(loaded.successRateThreshold).toBe(0.85);
    expect(loaded.costRiseThreshold).toBe(0.3);
    expect(loaded.alphaOverride).toBe(0.4);
    expect(resetForecastSettings()).toEqual(DEFAULT_FORECAST_SETTINGS);
    expect(getForecastSettings()).toEqual(DEFAULT_FORECAST_SETTINGS);
  });
});
