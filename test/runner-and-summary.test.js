import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createSecretStore } from "../src/config.js";
import { buildSlackPayload } from "../src/formatters/slack.js";
import { makeResult } from "../src/providers/result.js";
import { redactSecrets, runAccountChecks } from "../src/runner.js";
import { computeSummary } from "../src/summary.js";
import { parseIsoDate } from "../src/utils/date.js";

describe("Runner concurrency, ordering, and secret redaction", () => {
  it("preserves config order, respects concurrency, skips disabled accounts, and redacts secrets", async () => {
    let active = 0;
    let peak = 0;
    const secret = "ghp_super_secret_token_999";

    const accounts = [
      { id: "a1", provider: "githubOrg", category: "GitHub Organizations", name: "Org 1", account: "o1", tokenEnv: "TOK", enabled: true },
      { id: "a2", provider: "githubOrg", category: "GitHub Organizations", name: "Org 2", account: "o2", tokenEnv: "TOK", enabled: false },
      { id: "a3", provider: "githubOrg", category: "GitHub Organizations", name: "Org 3", account: "o3", tokenEnv: "TOK", enabled: true },
      { id: "a4", provider: "githubOrg", category: "GitHub Organizations", name: "Org 4", account: "o4", tokenEnv: "TOK", enabled: true },
    ];

    const results = await runAccountChecks(
      accounts,
      {
        asOf: parseIsoDate("2026-12-15"),
        secrets: createSecretStore({ TOK: secret }),
        httpGetJson: async (url) => {
          active++;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, url.includes("/o1/") ? 30 : 5));
          active--;
          if (url.includes("/o3/")) {
            throw new Error(`HTTP 401 unauthorized for ${secret}`);
          }
          return { usageItems: [{ date: "2026-12-14", product: "Actions", netAmount: 10 }] };
        },
      },
      { concurrency: 2, secretValues: [secret] }
    );

    assert.deepEqual(
      results.map((r) => r.id),
      ["a1", "a2", "a3", "a4"]
    );
    assert.ok(peak <= 2);
    assert.equal(results[0].mtdCost, 10);
    assert.equal(results[1].skipped, true);
    assert.match(results[2].error, /\[REDACTED\]/);
    assert.equal(results[2].error.includes(secret), false);
    assert.equal(results[3].mtdCost, 10);
  });

  it("redactSecrets replaces all occurrences safely", () => {
    assert.equal(
      redactSecrets("fail with secret123 and secret123", ["secret123"]),
      "fail with [REDACTED] and [REDACTED]"
    );
  });
});

describe("Summary & Slack Block Kit formatting", () => {
  it("handles mixed currencies without blindly summing USD and EUR", () => {
    const results = [
      makeResult({ id: "cf-us", provider: "cloudflare", category: "Cloudflare", name: "CF US", mtdCost: 30, yesterdayCost: 2, fixedMonthlyCost: 20, currency: "USD" }),
      makeResult({ id: "cf-eu", provider: "cloudflare", category: "Cloudflare", name: "CF EU", mtdCost: 15, yesterdayCost: 1, fixedMonthlyCost: 0, currency: "EUR" }),
    ];
    const asOf = parseIsoDate("2026-12-15");
    const summary = computeSummary(results, asOf);
    assert.equal(summary.mixedCurrencies, true);
    assert.deepEqual(summary.currencies, ["USD", "EUR"]);
    assert.equal(summary.byCurrency.USD.mtdTotal, 50);
    assert.equal(summary.byCurrency.EUR.mtdTotal, 15);

    const payload = buildSlackPayload(results, asOf, { monthlyBudget: 60, groupBy: "provider" });
    assert.match(payload.text, /\$50\.00 \+ EUR 15\.00 MTD/);
    const summaryBlock = payload.blocks[1];
    assert.match(summaryBlock.fields[3].text, /Monthly Budget \(USD\)/);
    assert.match(summaryBlock.fields[3].text, /:warning:/);
  });

  it("groups by group, hides disabled accounts by default, and shows per-account budget badge", () => {
    const results = [
      makeResult({ id: "a1", category: "Cloudflare", name: "CF Prod", group: "Work", mtdCost: 90, yesterdayCost: 5, budgetUsd: 100 }),
      makeResult({ id: "a2", category: "GitHub Organizations", name: "GH Org", group: "Work", mtdCost: 110, yesterdayCost: 4, budgetUsd: 100 }),
      makeResult({ id: "a3", category: "GitHub Personal", name: "GH Alt", group: "Personal", skipped: true, notes: ["Disabled in config"] }),
    ];

    const hiddenPayload = buildSlackPayload(results, parseIsoDate("2026-12-15"), {
      groupBy: "group",
      showSkipped: false,
    });
    const allText = JSON.stringify(hiddenPayload.blocks);
    assert.match(allText, /\*Work\*/);
    assert.match(allText, /:warning: 90% of \$100\.00/);
    assert.match(allText, /:rotating_light: 110% of \$100\.00/);
    assert.match(allText, /1 disabled account hidden/);
    assert.equal(allText.includes("GH Alt"), false);

    const shownPayload = buildSlackPayload(results, parseIsoDate("2026-12-15"), {
      groupBy: "group",
      showSkipped: true,
    });
    assert.match(JSON.stringify(shownPayload.blocks), /GH Alt/);
  });

  it("never exceeds Slack's hard 50-block limit even with 120 accounts", () => {
    const many = Array.from({ length: 120 }, (_, i) =>
      makeResult({
        id: `acc-${i}`,
        provider: "githubOrg",
        category: `Group ${i}`,
        name: `Account ${i} with a moderately long description for block sizing`,
        group: `Group ${i}`,
        mtdCost: i + 1,
        yesterdayCost: 0.5,
      })
    );

    const payload = buildSlackPayload(many, parseIsoDate("2026-12-15"), { groupBy: "group" });
    assert.ok(payload.blocks.length <= 50, `Expected <= 50 blocks, got ${payload.blocks.length}`);
    assert.match(JSON.stringify(payload.blocks), /50-block limit/);
  });
});
