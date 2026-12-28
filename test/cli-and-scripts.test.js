import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { generateEnvContent, main as generateEnvMain } from "../generate-env.js";
import { main as cliMain } from "../src/cli.js";
import { parseAndValidateConfig } from "../src/config.js";
import { main as syncMain, planSync } from "../sync-secrets-and-vars.js";

const SAMPLE_YAML = readFileSync(new URL("../accounts.example.yaml", import.meta.url), "utf8");

describe("daily-tally CLI", () => {
  it("supports --needs-blacksmith, --list-accounts, and --validate", async () => {
    const out1 = [];
    const code1 = await cliMain(["--needs-blacksmith"], {
      env: { BILLING_CONFIG_YAML: SAMPLE_YAML },
      loadEnvFile: () => false,
      stdout: (m) => out1.push(m),
      stderr: () => {},
    });
    assert.equal(code1, 0);
    assert.deepEqual(out1, ["true"]);

    const disabledBsYaml = SAMPLE_YAML.replace(/blacksmith:\r?\n(\s+)enabled:\s*true/, "blacksmith:\n$1enabled: false");
    const out2 = [];
    const code2 = await cliMain(["--needs-blacksmith"], {
      env: { BILLING_CONFIG_YAML: disabledBsYaml },
      loadEnvFile: () => false,
      stdout: (m) => out2.push(m),
      stderr: () => {},
    });
    assert.equal(code2, 0);
    assert.deepEqual(out2, ["false"]);

    // --validate fails when enabled secrets are missing
    const err3 = [];
    const code3 = await cliMain(["--validate"], {
      env: { BILLING_CONFIG_YAML: SAMPLE_YAML },
      loadEnvFile: () => false,
      stdout: () => {},
      stderr: (m) => err3.push(m),
    });
    assert.equal(code3, 1);
    assert.match(err3.join("\n"), /CF_PROD_API_TOKEN/);

    // --validate passes when all enabled credentials are in BILLING_SECRETS_JSON (disabled account token not required)
    const out4 = [];
    const code4 = await cliMain(["--validate"], {
      env: {
        BILLING_CONFIG_YAML: SAMPLE_YAML,
        BILLING_SECRETS_JSON: JSON.stringify({
          CF_PROD_ACCOUNT_ID: "id1",
          CF_PROD_API_TOKEN: "tok1",
          CF_PERSONAL_ACCOUNT_ID: "id2",
          CF_PERSONAL_API_TOKEN: "tok2",
          GH_PERSONAL_ALICE_TOKEN: "tok3",
          GH_ORG_ACME_TOKEN: "tok4",
          BLACKSMITH_API_TOKEN: "tok5",
        }),
      },
      loadEnvFile: () => false,
      stdout: (m) => out4.push(m),
      stderr: () => {},
    });
    assert.equal(code4, 0);
    assert.match(out4.join("\n"), /Configuration valid/);
  });

  it("filters accounts by --group and --provider and runs --dry-run --json", async () => {
    const out = [];
    const code = await cliMain(["--dry-run", "--json", "--group", "Work", "--provider", "github-org", "--date", "2026-12-20"], {
      env: {
        BILLING_CONFIG_YAML: SAMPLE_YAML,
        GH_ORG_ACME_TOKEN: "ghp_shared_token",
      },
      loadEnvFile: () => false,
      httpGetJson: async () => ({
        usageItems: [{ date: "2026-12-19", product: "Actions", netAmount: 12.5 }],
      }),
      stdout: (m) => out.push(m),
      stderr: () => {},
    });
    assert.equal(code, 0);
    const payload = JSON.parse(out.join("\n"));
    assert.match(payload.text, /\$25\.00 MTD/);
    assert.match(JSON.stringify(payload.blocks), /GitHub Org \(acme\)/);
    assert.match(JSON.stringify(payload.blocks), /GitHub Org \(acme-labs\)/);
    assert.equal(JSON.stringify(payload.blocks).includes("Cloudflare"), false);
  });
});

describe("generate-env.js", () => {
  it("generates commented env content, deduplicates shared keys, and comments disabled-only keys", () => {
    const cfg = parseAndValidateConfig(SAMPLE_YAML, { source: "accounts.example.yaml" });
    const content = generateEnvContent(cfg);

    assert.match(content, /^# Generated from accounts\.example\.yaml/m);
    assert.match(content, /^CF_PROD_ACCOUNT_ID=$/m);
    assert.match(content, /^CF_PROD_API_TOKEN=$/m);
    assert.match(content, /^# \[disabled\] GitHub Personal \(alice-alt\) \[gh-alice-alt\]/m);
    assert.match(content, /^# GH_PERSONAL_ALT_TOKEN=$/m);
    assert.match(content, /^# Used by: GitHub Org \(acme\) \[gh-org-acme\], GitHub Org \(acme-labs\) \[gh-org-labs\]$/m);
    assert.equal((content.match(/^GH_ORG_ACME_TOKEN=/gm) || []).length, 1);
    assert.match(content, /^BLACKSMITH_API_TOKEN=$/m);
    assert.match(content, /^SLACK_WEBHOOK_URL=$/m);
  });

  it("refuses to overwrite existing file without --merge or --force, and preserves values with --merge", async () => {
    const err = [];
    const code1 = await generateEnvMain(["--out", ".env"], {
      env: { BILLING_CONFIG_YAML: SAMPLE_YAML },
      fileExists: () => true,
      stdout: () => {},
      stderr: (m) => err.push(m),
    });
    assert.equal(code1, 1);
    assert.match(err.join("\n"), /already exists/);

    let written = "";
    const out = [];
    const code2 = await generateEnvMain(["--out", ".env", "--merge"], {
      env: { BILLING_CONFIG_YAML: SAMPLE_YAML },
      fileExists: () => true,
      readFile: () => "CF_PROD_API_TOKEN=existing-secret\nSLACK_WEBHOOK_URL=https://hooks.slack.com/test\nCUSTOM_NOTE=keep-me\n",
      writeFile: (_p, c) => {
        written = c;
      },
      stdout: (m) => out.push(m),
      stderr: () => {},
    });
    assert.equal(code2, 0);
    assert.match(written, /^CF_PROD_API_TOKEN=existing-secret$/m);
    assert.match(written, /^SLACK_WEBHOOK_URL=https:\/\/hooks\.slack\.com\/test$/m);
    assert.match(written, /^CUSTOM_NOTE=keep-me$/m);
    assert.match(written, /^GH_ORG_ACME_TOKEN=$/m);
  });
});

describe("sync-secrets-and-vars.js", () => {
  it("bundles referenced secrets into BILLING_SECRETS_JSON, syncs BILLING_CONFIG_YAML & SLACK_WEBHOOK_URL, and never prints secrets", async () => {
    const envFile = [
      "CF_PROD_ACCOUNT_ID=id-prod",
      "CF_PROD_API_TOKEN=super-secret-cf-prod",
      "CF_PERSONAL_ACCOUNT_ID=id-personal",
      "CF_PERSONAL_API_TOKEN=super-secret-cf-personal",
      "GH_PERSONAL_ALICE_TOKEN=super-secret-gh-alice",
      "GH_ORG_ACME_TOKEN=super-secret-gh-acme",
      "BLACKSMITH_API_TOKEN=super-secret-bs",
      "SLACK_WEBHOOK_URL=https://hooks.slack.com/services/T/B/X",
      "UNRELATED_KEY=should-not-be-bundled",
    ].join("\n");

    const cfg = parseAndValidateConfig(SAMPLE_YAML);
    const plan = planSync(
      cfg,
      SAMPLE_YAML,
      envFile.split("\n").map((l) => l.split("="))
    );
    assert.deepEqual(plan.missingRequired, []);
    const bundleAction = plan.actions.find((a) => a.name === "BILLING_SECRETS_JSON");
    const parsedBundle = JSON.parse(bundleAction.value);
    assert.equal(parsedBundle.CF_PROD_API_TOKEN, "super-secret-cf-prod");
    assert.equal("UNRELATED_KEY" in parsedBundle, false);
    assert.equal("GH_PERSONAL_ALT_TOKEN" in parsedBundle, false);

    // --dry-run must not invoke gh or leak secret values
    const outDry = [];
    let ghCount = 0;
    const dryCode = await syncMain(["--dry-run"], {
      env: { BILLING_CONFIG_YAML: SAMPLE_YAML },
      fileExists: () => true,
      readFile: () => envFile,
      runGh: () => {
        ghCount++;
        return { status: 0 };
      },
      stdout: (m) => outDry.push(m),
      stderr: () => {},
    });
    assert.equal(dryCode, 0);
    assert.equal(ghCount, 0);
    assert.equal(outDry.join("\n").includes("super-secret"), false);
    assert.match(outDry.join("\n"), /DRY\s+\[var\] BILLING_CONFIG_YAML/);
    assert.match(outDry.join("\n"), /DRY\s+\[secret\] BILLING_SECRETS_JSON \(7 key\(s\):/);
    assert.match(outDry.join("\n"), /DRY\s+\[secret\] SLACK_WEBHOOK_URL/);

    // Real sync forwards --repo and --env
    const ghCalls = [];
    const syncCode = await syncMain(["--repo", "org/repo", "--env", "prod"], {
      env: { BILLING_CONFIG_YAML: SAMPLE_YAML },
      fileExists: () => true,
      readFile: () => envFile,
      runGh: (args, input) => {
        ghCalls.push({ args, input });
        return { status: 0, stdout: "", stderr: "" };
      },
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(syncCode, 0);
    assert.equal(ghCalls.length, 3);
    assert.deepEqual(ghCalls[0].args, ["variable", "set", "BILLING_CONFIG_YAML", "--repo", "org/repo", "--env", "prod"]);
    assert.deepEqual(ghCalls[1].args, ["secret", "set", "BILLING_SECRETS_JSON", "--repo", "org/repo", "--env", "prod"]);
    assert.deepEqual(ghCalls[2].args, ["secret", "set", "SLACK_WEBHOOK_URL", "--repo", "org/repo", "--env", "prod"]);
  });

  it("fails when required secrets are missing unless --allow-missing is set", async () => {
    const err = [];
    const code = await syncMain(["--dry-run"], {
      env: { BILLING_CONFIG_YAML: SAMPLE_YAML },
      fileExists: () => true,
      readFile: () => "CF_PROD_API_TOKEN=only-one\n",
      stdout: () => {},
      stderr: (m) => err.push(m),
    });
    assert.equal(code, 1);
    assert.match(err.join("\n"), /Missing required value\(s\)/);
  });
});
