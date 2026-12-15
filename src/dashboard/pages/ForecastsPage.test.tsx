import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it } from "vitest";

import {
  addIsoDays,
  type AssetRow,
  type UtilizationRow,
  type VaultDataset,
} from "@/data";
import { stubSource } from "@/__tests__/harness";
import { VaultProvider } from "@/dashboard/VaultContext";
import { ForecastsPage } from "./ForecastsPage";

const mkAsset = (id: string, name: string): AssetRow => ({
  id,
  tenantId: "t",
  type: "skill",
  name,
  slug: id,
  description: "d",
  body: "b",
  version: "1.0.0",
  status: "active",
  riskLevel: "low",
  maturity: 0.8,
  tier: "stock",
  contentHash: id,
  ownerId: "o",
  originId: "g",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-06-01T00:00:00Z",
});

const mkUtil = (
  assetId: string,
  model: string,
  date: string,
  invocations: number,
  successes: number,
  cost: number,
): UtilizationRow => ({
  id: `${assetId}:${model}:${date}`,
  tenantId: "t",
  assetId,
  model,
  date,
  invocations,
  successes,
  errors: invocations - successes,
  refusals: 0,
  latencyMs: 300,
  tokens: invocations * 500,
  cost,
});

function buildFixtureDataset(): VaultDataset {
  const steady = mkAsset("as-steady", "Steady Skill");
  const declining = mkAsset("as-declining", "Declining Skill");
  const short = mkAsset("as-short", "New Skill");

  const utilization: UtilizationRow[] = [];
  for (let t = 0; t < 25; t += 1) {
    const date = addIsoDays("2026-05-01", t);
    utilization.push(mkUtil(steady.id, "claude-sonnet-4-6", date, 40, 38, 2));
    const sr = 0.96 - 0.005 * t;
    utilization.push(
      mkUtil(declining.id, "claude-opus-4-8", date, 40, Math.round(40 * sr), 4),
    );
  }
  for (let t = 0; t < 5; t += 1) {
    utilization.push(
      mkUtil(short.id, "claude-haiku-4-5", addIsoDays("2026-05-20", t), 3, 3, 0.1),
    );
  }

  return {
    assets: [steady, declining, short],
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
    telemetryMeta: {
      source: "claude-code",
      generatedAt: "2026-05-25T00:00:00Z",
      windowStart: "2026-05-01",
      windowEnd: "2026-05-25",
      sessions: 40,
      tracked: {
        invocations: true,
        successes: true,
        errors: true,
        latency: true,
        refusals: false,
        tokens: true,
        cost: true,
        model: true,
      },
    },
  };
}

describe("ForecastsPage", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("sorts flagged pairs to the top, marks insufficient-data pairs, and lets the user switch the selected pair", async () => {
    const user = userEvent.setup();
    const ds = buildFixtureDataset();
    render(
      <MemoryRouter initialEntries={["/forecasts"]}>
        <VaultProvider dataSource={stubSource(ds)}>
          <ForecastsPage />
        </VaultProvider>
      </MemoryRouter>,
    );

    const table = await screen.findByRole("table", {
      name: /skill and model pair 30-day forecasts/i,
    });
    const rows = within(table).getAllByRole("row").slice(1); // skip thead row
    expect(rows).toHaveLength(3);

    // Flagged declining pair must appear first.
    expect(within(rows[0]).getByText("Declining Skill")).toBeInTheDocument();
    expect(within(rows[0]).getByText("Trending down")).toBeInTheDocument();

    // Steady pair appears second.
    expect(within(rows[1]).getByText("Steady Skill")).toBeInTheDocument();
    expect(within(rows[1]).getByText("Steady")).toBeInTheDocument();

    // Short-history pair is marked insufficient data and not forecast.
    expect(within(rows[2]).getByText("New Skill")).toBeInTheDocument();
    expect(within(rows[2]).getByText("Insufficient data")).toBeInTheDocument();

    // Detail heading starts on the top flagged pair and updates when clicking Steady Skill.
    expect(
      screen.getByText(/Pair forecast: Declining Skill on claude-opus-4-8/i),
    ).toBeInTheDocument();
    await user.click(
      within(rows[1]).getByRole("button", { name: "Steady Skill" }),
    );
    expect(
      screen.getByText(/Pair forecast: Steady Skill on claude-sonnet-4-6/i),
    ).toBeInTheDocument();

    // Accuracy panel renders 7, 14, and 30 day horizon rows.
    const accuracyTable = screen.getByRole("table", {
      name: /overall forecast error at 7, 14, and 30 day horizons/i,
    });
    expect(within(accuracyTable).getByText(/7 days/)).toBeInTheDocument();
    expect(within(accuracyTable).getByText(/14 days/)).toBeInTheDocument();
    expect(within(accuracyTable).getByText(/30 days/)).toBeInTheDocument();
  });
});
