import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createSecretStore } from "../src/config.js";
import {
  blacksmithProvider,
  parseBlacksmithStorage,
  parseBlacksmithUsage,
} from "../src/providers/blacksmith.js";
import {
  cloudflareProvider,
  parseCloudflareBillableUsage,
  parseCloudflareSubscriptions,
} from "../src/providers/cloudflare.js";
import {
  githubOrgProvider,
  githubPersonalProvider,
  parseGitHubUsage,
} from "../src/providers/github.js";
import { parseIsoDate } from "../src/utils/date.js";

describe("Cloudflare provider", () => {
  it("parses billable usage across MTD, yesterday, and day-1 month boundary", () => {
    const payload = {
      result: [
        { ChargePeriodStart: "2026-11-30T00:00:00Z", ServiceName: "R2", ContractedCost: 0.4, BillingCurrency: "USD" },
        { ChargePeriodStart: "2026-12-01T00:00:00Z", ServiceName: "Workers", ContractedCost: 1.25, BillingCurrency: "USD" },
        { ChargePeriodStart: "2026-12-19T00:00:00Z", ServiceFamilyName: "R2", ContractedCost: 0.75, BillingCurrency: "USD" },
      ],
    };

    const res = parseCloudflareBillableUsage(payload, parseIsoDate("2026-12-01"), parseIsoDate("2026-12-19"));
    assert.ok(Math.abs(res.mtdCost - 2.0) < 1e-9);
    assert.ok(Math.abs(res.yesterdayCost - 0.75) < 1e-9);
    assert.equal(res.currency, "USD");

    const day1 = parseCloudflareBillableUsage(payload, parseIsoDate("2026-12-01"), parseIsoDate("2026-11-30"));
    assert.ok(Math.abs(day1.yesterdayCost - 0.4) < 1e-9);
  });

  it("normalizes subscriptions list and object, skipping canceled", () => {
    const listPayload = {
      result: [
        { price: 20, frequency: "monthly", state: "Paid" },
        { price: 120, frequency: "yearly", state: "Paid" },
        { price: 30, frequency: "quarterly", state: "Paid" },
        { price: 50, frequency: "monthly", state: "canceled" },
      ],
    };
    assert.ok(Math.abs(parseCloudflareSubscriptions(listPayload) - 40.0) < 1e-9);
    assert.ok(Math.abs(parseCloudflareSubscriptions({ result: { price: 5, frequency: "monthly", state: "Paid" } }) - 5.0) < 1e-9);
  });

  it("fetches Cloudflare billing and reports missing credentials cleanly", async () => {
    const secrets = createSecretStore({ CF_ID: "acc123", CF_TOK: "tok123" });
    const urls = [];
    const res = await cloudflareProvider.fetch(
      {
        id: "cf-prod",
        name: "Cloudflare (Prod)",
        accountIdEnv: "CF_ID",
        tokenEnv: "CF_TOK",
        includeSubscriptions: true,
      },
      {
        asOf: parseIsoDate("2026-12-20"),
        secrets,
        httpGetJson: async (url) => {
          urls.push(url);
          if (url.includes("/billable-usage")) {
            return {
              result: [
                { ChargePeriodStart: "2026-12-19T00:00:00Z", ServiceName: "Workers", ContractedCost: 2.5, BillingCurrency: "USD" },
              ],
            };
          }
          return { result: [{ price: 20, frequency: "monthly", state: "Paid" }] };
        },
      }
    );
    assert.equal(res.error, null);
    assert.equal(res.mtdCost, 2.5);
    assert.equal(res.yesterdayCost, 2.5);
    assert.equal(res.fixedMonthlyCost, 20);
    assert.equal(urls.length, 2);

    const missing = await cloudflareProvider.fetch(
      { id: "cf-miss", name: "CF Missing", accountIdEnv: "NO_ID", tokenEnv: "NO_TOK" },
      { asOf: parseIsoDate("2026-12-20"), secrets: createSecretStore({}) }
    );
    assert.match(missing.error, /Missing required credential/);
  });
});

describe("GitHub providers", () => {
  it("parses netAmount rather than grossAmount", () => {
    const payload = {
      usageItems: [
        { date: "2026-12-10", product: "Actions", grossAmount: 24, netAmount: 0 },
        { date: "2026-12-19", product: "Actions", grossAmount: 3.5, netAmount: 3.5 },
        { date: "2026-12-19", product: "Packages", grossAmount: 1.25, netAmount: 1.25 },
      ],
    };
    const res = parseGitHubUsage(payload, parseIsoDate("2026-12-19"));
    assert.ok(Math.abs(res.mtdCost - 4.75) < 1e-9);
    assert.ok(Math.abs(res.yesterdayCost - 4.75) < 1e-9);
  });

  it("queries previous month on day 1 for both personal and org accounts", async () => {
    const secrets = createSecretStore({ GH_PAT: "ghp_secret", GH_ORG_NAME: "acme" });
    const calls = [];
    const mockGet = async (url) => {
      calls.push(url);
      if (url.includes("month=11")) {
        return { usageItems: [{ date: "2026-11-30", product: "Actions", netAmount: 2.0 }] };
      }
      return { usageItems: [{ date: "2026-12-01", product: "Actions", netAmount: 0.5 }] };
    };

    const personal = await githubPersonalProvider.fetch(
      { id: "gh-p", name: "GitHub Personal (alice)", account: "alice", tokenEnv: "GH_PAT", hasExplicitName: false },
      { asOf: parseIsoDate("2026-12-01"), secrets, httpGetJson: mockGet }
    );
    assert.equal(personal.mtdCost, 0.5);
    assert.equal(personal.yesterdayCost, 2.0);
    assert.ok(calls[0].includes("/users/alice/"));

    const org = await githubOrgProvider.fetch(
      { id: "gh-o", name: "GitHub Org", accountEnv: "GH_ORG_NAME", tokenEnv: "GH_PAT", hasExplicitName: false },
      { asOf: parseIsoDate("2026-12-01"), secrets, httpGetJson: mockGet }
    );
    assert.equal(org.name, "GitHub Org (acme)");
    assert.equal(org.mtdCost, 0.5);
    assert.equal(org.yesterdayCost, 2.0);
    assert.ok(calls[2].includes("/organizations/acme/"));
  });
});

describe("Blacksmith provider", () => {
  it("parses runner usage and storage payloads", () => {
    const u = parseBlacksmithUsage({
      data: [
        { runner_type: "4vcpu-linux", cost: 12.5 },
        { runner_type: "8vcpu-linux", estimated_cost: 7.5 },
      ],
    });
    assert.equal(u.total, 20);
    assert.deepEqual(u.breakdown, { "4vcpu-linux": 12.5, "8vcpu-linux": 7.5 });
    assert.equal(parseBlacksmithStorage({ total_cost: 3.25 }), 3.25);
  });

  it("logs in, queries compute + storage, and handles ENOENT cleanly", async () => {
    const secrets = createSecretStore({ BS_TOK: "bs_secret" });
    const invocations = [];
    const res = await blacksmithProvider.fetch(
      { id: "bs", name: "Blacksmith.sh (acme)", org: "acme", tokenEnv: "BS_TOK", hasExplicitName: true },
      {
        asOf: parseIsoDate("2026-12-10"),
        secrets,
        env: {},
        spawnSync: (bin, args) => {
          invocations.push([bin, args]);
          if (args[0] === "auth") return { status: 0, stdout: "", stderr: "" };
          if (args[1] === "storage") return { status: 0, stdout: JSON.stringify({ cost: 1.5 }), stderr: "" };
          if (args.includes("1d")) return { status: 0, stdout: JSON.stringify([{ runner_type: "4vcpu", cost: 2.0 }]), stderr: "" };
          return { status: 0, stdout: JSON.stringify([{ runner_type: "4vcpu", cost: 15.0 }]), stderr: "" };
        },
      }
    );
    assert.equal(res.error, null);
    assert.equal(res.mtdCost, 16.5);
    assert.equal(res.yesterdayCost, 2.0);
    assert.equal(res.breakdown["Storage (Sticky Disks/Cache)"], 1.5);
    assert.equal(invocations.length, 4);

    const missingBin = await blacksmithProvider.fetch(
      { id: "bs", name: "Blacksmith.sh", tokenEnv: "BS_TOK", hasExplicitName: true },
      {
        asOf: parseIsoDate("2026-12-10"),
        secrets,
        env: {},
        spawnSync: () => ({ error: Object.assign(new Error("not found"), { code: "ENOENT" }) }),
      }
    );
    assert.match(missingBin.error, /blacksmith CLI not found/);
  });
});
