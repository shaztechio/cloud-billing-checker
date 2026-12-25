import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildSlackPayload,
  computeSummary,
  fetchBlacksmith,
  fetchGitHubBilling,
  fetchGitHubOrg,
  fetchGitHubPersonal,
  main,
  parseBlacksmithStorage,
  parseBlacksmithUsage,
  parseCloudflareBillableUsage,
  parseCloudflareSubscriptions,
  parseGitHubUsage,
  parseIsoDate,
} from "./daily-tally.js";

describe("Cloudflare parsing", () => {
  it("computes MTD, yesterday delta, and service breakdown", () => {
    const payload = {
      result: [
        {
          ChargePeriodStart: "2026-11-30T00:00:00Z",
          ServiceName: "Workers Standard",
          ContractedCost: 9.99,
          BillingCurrency: "USD",
        },
        {
          ChargePeriodStart: "2026-12-01T00:00:00Z",
          ServiceName: "Workers Standard",
          ContractedCost: 1.25,
          BillingCurrency: "USD",
        },
        {
          ChargePeriodStart: "2026-12-19T00:00:00Z",
          ServiceName: "Workers Standard",
          ContractedCost: 0.5,
          BillingCurrency: "USD",
        },
        {
          ChargePeriodStart: "2026-12-19T00:00:00Z",
          ServiceFamilyName: "R2",
          ContractedCost: 0.75,
          BillingCurrency: "USD",
        },
      ],
    };

    const res = parseCloudflareBillableUsage(
      payload,
      parseIsoDate("2026-12-01"),
      parseIsoDate("2026-12-19")
    );
    assert.ok(Math.abs(res.mtdCost - 2.5) < 1e-9);
    assert.ok(Math.abs(res.yesterdayCost - 1.25) < 1e-9);
    assert.ok(Math.abs(res.breakdown["Workers Standard"] - 1.75) < 1e-9);
    assert.ok(Math.abs(res.breakdown.R2 - 0.75) < 1e-9);
    assert.equal(res.currency, "USD");
  });

  it("handles day-1 boundary where yesterday is in the previous month", () => {
    const payload = {
      result: [
        {
          ChargePeriodStart: "2026-11-30T00:00:00Z",
          ServiceName: "R2",
          ContractedCost: 0.4,
          BillingCurrency: "USD",
        },
        {
          ChargePeriodStart: "2026-12-01T00:00:00Z",
          ServiceName: "R2",
          ContractedCost: 0.1,
          BillingCurrency: "USD",
        },
      ],
    };

    const res = parseCloudflareBillableUsage(
      payload,
      parseIsoDate("2026-12-01"),
      parseIsoDate("2026-11-30")
    );
    assert.ok(Math.abs(res.mtdCost - 0.1) < 1e-9);
    assert.ok(Math.abs(res.yesterdayCost - 0.4) < 1e-9);
    assert.deepEqual(res.breakdown, { R2: 0.1 });
  });

  it("normalizes subscriptions list and single object, skipping canceled", () => {
    const listPayload = {
      result: [
        { price: 20, frequency: "monthly", state: "Paid" },
        { price: 120, frequency: "yearly", state: "Paid" },
        { price: 30, frequency: "quarterly", state: "Paid" },
        { price: 50, frequency: "monthly", state: "canceled" },
      ],
    };
    assert.ok(Math.abs(parseCloudflareSubscriptions(listPayload) - 40.0) < 1e-9);

    const dictPayload = {
      result: { price: 5, frequency: "monthly", state: "Paid" },
    };
    assert.ok(Math.abs(parseCloudflareSubscriptions(dictPayload) - 5.0) < 1e-9);
  });
});

describe("GitHub parsing", () => {
  it("uses netAmount rather than grossAmount and handles free-tier items", () => {
    const payload = {
      usageItems: [
        {
          date: "2026-12-10",
          product: "Actions",
          sku: "Actions Linux",
          grossAmount: 24.0,
          discountAmount: 24.0,
          netAmount: 0.0,
        },
        {
          date: "2026-12-19",
          product: "Actions",
          sku: "Actions Linux",
          grossAmount: 10.0,
          discountAmount: 2.0,
          netAmount: 8.0,
        },
        {
          date: "2026-12-19",
          product: "Codespaces",
          grossAmount: 4.5,
          netAmount: 2.5,
        },
      ],
    };

    const res = parseGitHubUsage(payload, parseIsoDate("2026-12-19"));
    assert.ok(Math.abs(res.mtdCost - 10.5) < 1e-9);
    assert.ok(Math.abs(res.yesterdayCost - 10.5) < 1e-9);
    assert.ok(Math.abs(res.breakdown.Actions - 8.0) < 1e-9);
    assert.ok(Math.abs(res.breakdown.Codespaces - 2.5) < 1e-9);
  });

  it("handles empty usageItems", () => {
    const res = parseGitHubUsage({ usageItems: [] }, parseIsoDate("2026-12-19"));
    assert.equal(res.mtdCost, 0);
    assert.equal(res.yesterdayCost, 0);
    assert.deepEqual(res.breakdown, {});
  });

  it("fetches previous month yesterday on day 1 of the month", async () => {
    const calls = [];
    const responses = [
      { usageItems: [{ date: "2026-12-01", product: "Actions", netAmount: 1.0 }] },
      { usageItems: [{ date: "2026-11-30", product: "Actions", netAmount: 3.5 }] },
    ];
    const mockGetJson = async (url) => {
      calls.push(url);
      return responses[calls.length - 1];
    };

    const res = await fetchGitHubBilling(
      "user",
      "octocat",
      "tok",
      "GitHub Personal (octocat)",
      parseIsoDate("2026-12-01"),
      mockGetJson
    );
    assert.equal(calls.length, 2);
    assert.match(calls[0], /year=2026&month=12/);
    assert.match(calls[1], /year=2026&month=11&day=30/);
    assert.ok(Math.abs(res.mtdCost - 1.0) < 1e-9);
    assert.ok(Math.abs(res.yesterdayCost - 3.5) < 1e-9);
  });

  it("skips GitHub personal and org checks when account env vars are unset", async () => {
    const asOf = parseIsoDate("2026-12-20");
    const personal = await fetchGitHubPersonal(asOf, { GITHUB_PERSONAL_TOKEN: "tok" });
    assert.equal(personal.skipped, true);
    assert.equal(personal.name, "GitHub Personal");

    const org = await fetchGitHubOrg(asOf, { GITHUB_ORG_TOKEN: "tok" });
    assert.equal(org.skipped, true);
    assert.equal(org.name, "GitHub Org");
  });
});

describe("Blacksmith parsing", () => {
  it("parses wrapped data object and bare array variants", () => {
    const wrapped = {
      data: [
        { runner_type: "blacksmith-4vcpu-ubuntu-2404", cost: 12.4 },
        { sku: "blacksmith-8vcpu-ubuntu-2404", estimated_cost: 5.6 },
      ],
    };
    const res1 = parseBlacksmithUsage(wrapped);
    assert.ok(Math.abs(res1.total - 18.0) < 1e-9);
    assert.ok(Math.abs(res1.breakdown["blacksmith-4vcpu-ubuntu-2404"] - 12.4) < 1e-9);
    assert.ok(Math.abs(res1.breakdown["blacksmith-8vcpu-ubuntu-2404"] - 5.6) < 1e-9);

    const bare = [
      { name: "runner-a", total_cost: 2.25 },
      { type: "runner-b", cost_usd: 0.75 },
    ];
    const res2 = parseBlacksmithUsage(bare);
    assert.ok(Math.abs(res2.total - 3.0) < 1e-9);
    assert.ok(Math.abs(res2.breakdown["runner-a"] - 2.25) < 1e-9);
    assert.ok(Math.abs(res2.breakdown["runner-b"] - 0.75) < 1e-9);
  });

  it("parses storage dict and array variants", () => {
    assert.ok(Math.abs(parseBlacksmithStorage({ storage_gb_months: 10, cost: 3.25 }) - 3.25) < 1e-9);
    assert.ok(Math.abs(parseBlacksmithStorage([{ amount: 1.5 }, { estimated_cost: 0.5 }]) - 2.0) < 1e-9);
  });

  it("logs in non-interactively via stdin using GITHUB_ORG fallback and parses usage + storage", () => {
    const calls = [];
    const responses = [
      { status: 0, stdout: "", stderr: "" },
      { status: 0, stdout: JSON.stringify({ data: [{ runner_type: "ubuntu", cost: 4.5 }] }), stderr: "" },
      { status: 0, stdout: JSON.stringify({ data: [{ runner_type: "ubuntu", cost: 0.75 }] }), stderr: "" },
      { status: 0, stdout: JSON.stringify({ cost: 1.25 }), stderr: "" },
    ];
    const mockSpawn = (bin, args, options) => {
      calls.push({ bin, args, options });
      return responses.shift();
    };

    const res = fetchBlacksmith(
      parseIsoDate("2026-12-20"),
      { BLACKSMITH_API_TOKEN: "bs-token", GITHUB_ORG: "example-org" },
      mockSpawn
    );

    assert.equal(res.error, null);
    assert.equal(res.skipped, false);
    assert.deepEqual(calls[0].args, [
      "auth",
      "login",
      "--api-token",
      "-",
      "--non-interactive",
      "--organization",
      "example-org",
    ]);
    assert.equal(calls[0].options.input, "bs-token\n");
    assert.ok(Math.abs(res.mtdCost - 5.75) < 1e-9);
    assert.ok(Math.abs(res.yesterdayCost - 0.75) < 1e-9);
    assert.ok(Math.abs(res.breakdown.ubuntu - 4.5) < 1e-9);
    assert.ok(Math.abs(res.breakdown["Storage (Sticky Disks/Cache)"] - 1.25) < 1e-9);
  });
});

describe("Summary, Slack formatting, and CLI", () => {
  it("computes EOM projection, budget warnings, and renders errors/skipped cleanly", () => {
    const results = [
      {
        name: "Cloudflare",
        mtdCost: 10.0,
        yesterdayCost: 1.0,
        fixedMonthlyCost: 5.0,
        breakdown: { Workers: 10.0 },
        currency: "USD",
        notes: [],
        error: null,
        skipped: false,
      },
      {
        name: "GitHub Personal (octocat)",
        mtdCost: 0.0,
        yesterdayCost: 0.0,
        fixedMonthlyCost: 0.0,
        breakdown: {},
        currency: "USD",
        notes: [],
        error: null,
        skipped: false,
      },
      {
        name: "GitHub Org (example-org)",
        mtdCost: 0,
        yesterdayCost: null,
        fixedMonthlyCost: 0,
        breakdown: {},
        currency: "USD",
        notes: [],
        error: "HTTP 403: forbidden",
        skipped: false,
      },
      {
        name: "Blacksmith.sh",
        mtdCost: 0,
        yesterdayCost: null,
        fixedMonthlyCost: 0,
        breakdown: {},
        currency: "USD",
        notes: ["Disabled"],
        error: null,
        skipped: true,
      },
    ];

    const asOf = parseIsoDate("2026-12-10");
    const summary = computeSummary(results, asOf);
    assert.ok(Math.abs(summary.mtdMetered - 10.0) < 1e-9);
    assert.ok(Math.abs(summary.fixedMonthly - 5.0) < 1e-9);
    assert.ok(Math.abs(summary.mtdTotal - 15.0) < 1e-9);
    assert.ok(Math.abs(summary.yesterdayTotal - 1.0) < 1e-9);
    // 5 fixed + (10 / 10) * 31 = 36
    assert.ok(Math.abs(summary.projectedEom - 36.0) < 1e-9);

    const warnJson = JSON.stringify(buildSlackPayload(results, asOf, 18.0));
    assert.ok(warnJson.includes(":warning:"));
    assert.ok(warnJson.includes("HTTP 403: forbidden"));
    assert.ok(warnJson.includes("_Skipped_"));

    const alertJson = JSON.stringify(buildSlackPayload(results, asOf, 12.0));
    assert.ok(alertJson.includes(":rotating_light:"));
  });

  it("exits 0 on --dry-run and prints formatted summary", async () => {
    const output = [];
    const code = await main(["--dry-run", "--date", "2026-12-20"], {
      env: {},
      loadEnvFile: () => {},
      stdout: (msg) => output.push(msg),
      stderr: (msg) => output.push(msg),
      fetchCloudflare: async () => ({
        name: "Cloudflare",
        mtdCost: 2.0,
        yesterdayCost: 0.5,
        fixedMonthlyCost: 0,
        breakdown: {},
        currency: "USD",
        notes: [],
        error: null,
        skipped: false,
      }),
      fetchGitHubPersonal: async () => ({
        name: "GitHub Personal (octocat)",
        mtdCost: 0.0,
        yesterdayCost: 0.0,
        fixedMonthlyCost: 0,
        breakdown: {},
        currency: "USD",
        notes: [],
        error: null,
        skipped: false,
      }),
      fetchGitHubOrg: async () => ({
        name: "GitHub Org (example-org)",
        mtdCost: 4.0,
        yesterdayCost: 1.0,
        fixedMonthlyCost: 0,
        breakdown: {},
        currency: "USD",
        notes: [],
        error: null,
        skipped: false,
      }),
      fetchBlacksmith: async () => ({
        name: "Blacksmith.sh",
        mtdCost: 6.0,
        yesterdayCost: 2.0,
        fixedMonthlyCost: 0,
        breakdown: {},
        currency: "USD",
        notes: [],
        error: null,
        skipped: false,
      }),
    });

    assert.equal(code, 0);
    const joined = output.join("\n");
    assert.ok(joined.includes("$12.00 MTD"));
    assert.ok(joined.includes("+$3.50 yesterday"));
  });
});
