import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  ConfigError,
  createSecretStore,
  extractEnvRefs,
  parseAndValidateConfig,
} from "../src/config.js";
import { validateAgainstSchema } from "../src/schema-validator.js";
import { parseYaml } from "../src/utils/yaml.js";

describe("Schema validation & config normalization", () => {
  it("validates accounts.example.yaml against accounts.schema.json", () => {
    const text = readFileSync(new URL("../accounts.example.yaml", import.meta.url), "utf8");
    const config = parseAndValidateConfig(text, { source: "accounts.example.yaml" });
    assert.equal(config.version, 1);
    assert.equal(config.defaults.concurrency, 4);
    assert.equal(config.defaults.monthlyBudgetUsd, 500);
    assert.equal(config.defaults.groupBy, "provider");
    assert.equal(config.accounts.length, 7);
    assert.equal(config.accounts.find((a) => a.id === "gh-alice-alt").enabled, false);
  });

  it("rejects unknown keys, invalid types, non-boolean enabled, and XOR violations", () => {
    const badYaml = `
version: 2
extraTop: true
defaults:
  concurrency: 0
  groupBy: invalid
providers:
  cloudflare:
    - id: BAD_ID
      enabled: "true"
      accountId: abc
      accountIdEnv: CF_ID
      tokenEnv: 123-bad
      unknownField: 1
  githubOrg:
    - tokenEnv: GH_TOKEN
  blacksmith:
    org: acme
    orgEnv: BS_ORG
`;
    const res = validateAgainstSchema(parseYaml(badYaml));
    assert.equal(res.valid, false);
    const msgs = res.errors.map((e) => `${e.path}: ${e.message}`);
    assert.ok(msgs.some((m) => m.includes("version") && m.includes("must equal 1")));
    assert.ok(msgs.some((m) => m.includes("extraTop") && m.includes("unknown property")));
    assert.ok(msgs.some((m) => m.includes("defaults.concurrency") && m.includes(">= 1")));
    assert.ok(msgs.some((m) => m.includes("defaults.groupBy") && m.includes("must be one of")));
    assert.ok(msgs.some((m) => m.includes("providers.cloudflare[0].enabled") && m.includes("expected boolean")));
    assert.ok(msgs.some((m) => m.includes("providers.cloudflare[0]") && m.includes("exactly one")));
    assert.ok(msgs.some((m) => m.includes("providers.cloudflare[0].unknownField")));
    assert.ok(msgs.some((m) => m.includes("providers.githubOrg[0]") && m.includes('"account" or "accountEnv"')));
    assert.ok(msgs.some((m) => m.includes("providers.blacksmith") && m.includes('cannot specify both "org" and "orgEnv"')));
  });

  it("auto-generates deterministic unique IDs and rejects explicit duplicate IDs", () => {
    const autoYaml = `
version: 1
providers:
  githubOrg:
    - account: acme
      tokenEnv: GH_TOK
    - account: acme
      tokenEnv: GH_TOK
`;
    const cfg = parseAndValidateConfig(autoYaml);
    assert.deepEqual(
      cfg.accounts.map((a) => a.id),
      ["githuborg-acme", "githuborg-acme-2"]
    );

    const dupYaml = `
version: 1
providers:
  cloudflare:
    - id: same-id
      accountId: acc1
      tokenEnv: T1
  githubOrg:
    - id: same-id
      account: acme
      tokenEnv: T2
`;
    assert.throws(() => parseAndValidateConfig(dupYaml), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.match(err.message, /duplicate account id "same-id"/);
      return true;
    });
  });

  it("deduplicates shared tokenEnv in extractEnvRefs and tracks disabled-only vars", () => {
    const text = readFileSync(new URL("../accounts.example.yaml", import.meta.url), "utf8");
    const cfg = parseAndValidateConfig(text);
    const refs = extractEnvRefs(cfg, { includeDisabled: true });

    const shared = refs.find((r) => r.envName === "GH_ORG_ACME_TOKEN");
    assert.ok(shared);
    assert.equal(shared.usedBy.length, 2);
    assert.equal(shared.anyEnabled, true);

    const disabledOnly = refs.find((r) => r.envName === "GH_PERSONAL_ALT_TOKEN");
    assert.ok(disabledOnly);
    assert.equal(disabledOnly.anyEnabled, false);

    const enabledOnly = extractEnvRefs(cfg, { includeDisabled: false });
    assert.equal(
      enabledOnly.some((r) => r.envName === "GH_PERSONAL_ALT_TOKEN"),
      false
    );
  });

  it("resolves secrets from env first, falling back to BILLING_SECRETS_JSON", () => {
    const store = createSecretStore({
      DIRECT_KEY: "from-env",
      BILLING_SECRETS_JSON: JSON.stringify({
        DIRECT_KEY: "from-bundle",
        BUNDLE_ONLY: "bundle-secret",
      }),
    });
    assert.equal(store.get("DIRECT_KEY"), "from-env");
    assert.equal(store.sourceOf("DIRECT_KEY"), "env");
    assert.equal(store.get("BUNDLE_ONLY"), "bundle-secret");
    assert.equal(store.sourceOf("BUNDLE_ONLY"), "BILLING_SECRETS_JSON");
    assert.equal(store.get("MISSING"), "");
    assert.equal(store.sourceOf("MISSING"), "missing");

    assert.throws(
      () => createSecretStore({ BILLING_SECRETS_JSON: "{bad json" }),
      /Invalid BILLING_SECRETS_JSON/
    );
  });
});
