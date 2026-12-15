import { useState } from "react";

import { type ForecastSettings } from "@/data/forecast/types";
import { Panel } from "@/dashboard/components/Panel";
import { useVault } from "@/dashboard/VaultContext";
import { defaultFilters, type VaultFilters } from "@/dashboard/filters";
import type { TimeRangePreset } from "@/dashboard/timeRange";
import {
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
  type ThemePref,
} from "@/dashboard/settings/preferences";

const selectClass =
  "rounded-md border border-border-strong bg-surface-raised px-2.5 py-1.5 text-sm text-fg";
const numberInputClass =
  "w-24 rounded-md border border-border-strong bg-surface-raised px-2.5 py-1.5 font-mono text-sm tabular-nums text-fg";

const TYPES = ["skill", "subagent", "prompt", "mcp-server", "hook", "command", "workflow"];
const TIERS = ["stock", "custom", "forked"];
const STATUSES = ["active", "deprecated", "retired", "plugin-managed", "project-specific"];
const RISKS = ["low", "medium", "high"];
const RANGES: TimeRangePreset[] = ["7d", "30d", "90d", "all"];

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border py-3 last:border-b-0">
      <div className="min-w-0">
        <div className="text-sm font-medium text-fg">{label}</div>
        {hint && <div className="text-xs text-subtle">{hint}</div>}
      </div>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}

function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  label: string;
}) {
  return (
    <div aria-label={label} className="inline-flex rounded-md border border-border-strong p-0.5" role="group">
      {options.map((opt) => (
        <button
          aria-pressed={value === opt.value}
          className={`rounded px-3 py-1 text-sm ${
            value === opt.value ? "bg-accent/15 text-fg" : "text-muted hover:text-fg"
          }`}
          key={opt.value}
          onClick={() => onChange(opt.value)}
          type="button"
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

/** The persistent preferences home. Theme and the live scopes (time range,
 * filters) apply immediately and are saved as the load-time defaults; the sidebar
 * choice sets the initial state for the next load. */
export function PreferencesSection() {
  const { setTimeRangePreset, setFilters, filters: liveFilters } = useVault();
  const [theme, setThemeState] = useState<ThemePref>(() => getTheme());
  const [range, setRange] = useState<TimeRangePreset>(() => getDefaultRange());
  const [filters, setLocalFilters] = useState<VaultFilters>(() => getDefaultFilters());
  const [collapsed, setCollapsed] = useState(() => getSidebarStartsCollapsed());
  const [forecast, setForecastState] = useState<ForecastSettings>(() =>
    getForecastSettings(),
  );

  function updateForecast<K extends keyof ForecastSettings>(
    key: K,
    value: ForecastSettings[K],
  ) {
    const next = { ...forecast, [key]: value };
    setForecastState(next);
    setForecastSettings(next);
  }

  function restoreForecastDefaults() {
    setForecastState(resetForecastSettings());
  }

  function chooseTheme(next: ThemePref) {
    setTheme(next);
    setThemeState(next);
  }

  function chooseRange(next: TimeRangePreset) {
    setRange(next);
    setDefaultRange(next);
    setTimeRangePreset(next);
  }

  function chooseFilter(key: keyof VaultFilters, value: string) {
    const next = { ...filters, [key]: value } as VaultFilters;
    setLocalFilters(next);
    setDefaultFilters(next);
    setFilters({ ...liveFilters, [key]: value } as VaultFilters);
  }

  function resetFilters() {
    setLocalFilters({ ...defaultFilters });
    setDefaultFilters(defaultFilters);
    setFilters({ ...liveFilters, type: "all", tier: "all", status: "all", risk: "all" });
  }

  function chooseSidebar(next: boolean) {
    setCollapsed(next);
    setSidebarStartsCollapsed(next);
  }

  return (
    <section aria-labelledby="settings-preferences" className="space-y-4" id="preferences">
      <div>
        <h2 className="font-display text-lg font-semibold tracking-tight text-fg" id="settings-preferences">
          Preferences
        </h2>
        <p className="mt-1 text-sm text-muted">
          Your defaults. Theme, range, and filters apply now and on every load.
        </p>
      </div>

      <Panel title="Display">
        <Field label="Theme">
          <Segmented
            label="Theme"
            onChange={chooseTheme}
            options={[
              { value: "light", label: "Light" },
              { value: "dark", label: "Dark" },
            ]}
            value={theme}
          />
        </Field>
        <Field hint="Sets the initial sidebar state on the next load." label="Sidebar starts">
          <Segmented
            label="Sidebar starts"
            onChange={(v) => chooseSidebar(v === "collapsed")}
            options={[
              { value: "expanded", label: "Expanded" },
              { value: "collapsed", label: "Collapsed" },
            ]}
            value={collapsed ? "collapsed" : "expanded"}
          />
        </Field>
      </Panel>

      <Panel title="Data defaults">
        <Field label="Default time range">
          <select
            aria-label="Default time range"
            className={selectClass}
            onChange={(e) => chooseRange(e.target.value as TimeRangePreset)}
            value={range}
          >
            {RANGES.map((r) => (
              <option key={r} value={r}>
                {r === "all" ? "All time" : r}
              </option>
            ))}
          </select>
        </Field>
        <Field hint="Applied on load so you land on the slice you care about." label="Default filters">
          <select aria-label="Default type" className={selectClass} onChange={(e) => chooseFilter("type", e.target.value)} value={filters.type}>
            <option value="all">All types</option>
            {TYPES.map((t) => (
              <option key={t} value={t}>{t}</option>
            ))}
          </select>
          <select aria-label="Default tier" className={selectClass} onChange={(e) => chooseFilter("tier", e.target.value)} value={filters.tier}>
            <option value="all">All tiers</option>
            {TIERS.map((t) => (
              <option key={t} value={t}>{t}</option>
            ))}
          </select>
          <select aria-label="Default status" className={selectClass} onChange={(e) => chooseFilter("status", e.target.value)} value={filters.status}>
            <option value="all">All statuses</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
          <select aria-label="Default risk" className={selectClass} onChange={(e) => chooseFilter("risk", e.target.value)} value={filters.risk}>
            <option value="all">All risk</option>
            {RISKS.map((r) => (
              <option key={r} value={r}>{r}</option>
            ))}
          </select>
          <button
            className="rounded-md border border-border-strong px-2.5 py-1.5 text-sm text-muted hover:bg-surface-inset hover:text-fg"
            onClick={resetFilters}
            type="button"
          >
            Reset to all
          </button>
        </Field>
      </Panel>

      <Panel
        action={
          <button
            className="rounded-md border border-border-strong px-2.5 py-1 text-xs text-muted hover:bg-surface-inset hover:text-fg"
            onClick={restoreForecastDefaults}
            type="button"
          >
            Reset forecast defaults
          </button>
        }
        title="Forecasting & early warnings"
      >
        <Field
          hint="Flag a pair as trending down if its 30-day forecast falls below this success rate."
          label="Success-rate alert floor (%)"
        >
          <input
            aria-label="Success-rate alert floor (%)"
            className={numberInputClass}
            max={99}
            min={10}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (Number.isFinite(v)) {
                updateForecast("successRateThreshold", Math.min(0.99, Math.max(0.1, v / 100)));
              }
            }}
            step={1}
            type="number"
            value={Math.round(forecast.successRateThreshold * 100)}
          />
        </Field>
        <Field
          hint="Flag a pair as trending down if a negative trend projects a drop larger than this many percentage points."
          label="Max projected 30-day drop (pp)"
        >
          <input
            aria-label="Max projected 30-day drop (pp)"
            className={numberInputClass}
            max={50}
            min={1}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (Number.isFinite(v)) {
                updateForecast("maxSuccessDrop", Math.min(0.5, Math.max(0.01, v / 100)));
              }
            }}
            step={1}
            type="number"
            value={Math.round(forecast.maxSuccessDrop * 100)}
          />
        </Field>
        <Field
          hint="Flag cost rising if projected 30-day cost per run climbs more than this percentage."
          label="Cost-per-run rise alert (%)"
        >
          <input
            aria-label="Cost-per-run rise alert (%)"
            className={numberInputClass}
            max={200}
            min={5}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (Number.isFinite(v)) {
                updateForecast("costRiseThreshold", Math.min(2, Math.max(0.05, v / 100)));
              }
            }}
            step={5}
            type="number"
            value={Math.round(forecast.costRiseThreshold * 100)}
          />
        </Field>
        <Field
          hint="Skip pairs with shorter history or fewer total runs and mark them insufficient data."
          label="Minimum history (days / runs)"
        >
          <input
            aria-label="Minimum history days"
            className={numberInputClass}
            max={90}
            min={7}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (Number.isFinite(v)) {
                updateForecast("minHistoryDays", Math.round(Math.min(90, Math.max(7, v))));
              }
            }}
            step={1}
            type="number"
            value={forecast.minHistoryDays}
          />
          <span className="text-xs text-subtle">days</span>
          <input
            aria-label="Minimum total runs"
            className={numberInputClass}
            max={500}
            min={5}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (Number.isFinite(v)) {
                updateForecast("minTotalRuns", Math.round(Math.min(500, Math.max(5, v))));
              }
            }}
            step={5}
            type="number"
            value={forecast.minTotalRuns}
          />
          <span className="text-xs text-subtle">runs</span>
        </Field>
        <Field
          hint="Leave alpha or beta blank to fit automatically by grid search."
          label="Smoothing parameters (grid step, alpha, beta)"
        >
          <select
            aria-label="Grid search step"
            className={selectClass}
            onChange={(e) => updateForecast("gridStep", Number(e.target.value))}
            value={forecast.gridStep}
          >
            <option value={0.05}>Step 0.05</option>
            <option value={0.1}>Step 0.10</option>
          </select>
          <input
            aria-label="Fixed alpha override"
            className={numberInputClass}
            max={0.95}
            min={0.05}
            onChange={(e) => {
              if (e.target.value === "") {
                updateForecast("alphaOverride", null);
                return;
              }
              const v = Number(e.target.value);
              if (Number.isFinite(v)) {
                updateForecast("alphaOverride", Math.min(0.99, Math.max(0.01, v)));
              }
            }}
            placeholder="alpha auto"
            step={0.05}
            type="number"
            value={forecast.alphaOverride ?? ""}
          />
          <input
            aria-label="Fixed beta override"
            className={numberInputClass}
            max={0.95}
            min={0}
            onChange={(e) => {
              if (e.target.value === "") {
                updateForecast("betaOverride", null);
                return;
              }
              const v = Number(e.target.value);
              if (Number.isFinite(v)) {
                updateForecast("betaOverride", Math.min(0.99, Math.max(0, v)));
              }
            }}
            placeholder="beta auto"
            step={0.05}
            type="number"
            value={forecast.betaOverride ?? ""}
          />
        </Field>
      </Panel>
    </section>
  );
}
