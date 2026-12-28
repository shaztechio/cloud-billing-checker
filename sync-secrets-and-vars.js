#!/usr/bin/env node
/**
 * Sync accounts.yaml (as BILLING_CONFIG_YAML variable), referenced secrets from .env
 * (as BILLING_SECRETS_JSON secret), and SLACK_WEBHOOK_URL to GitHub Actions via `gh`.
 *
 * Uses only Node.js built-ins (Node 20+).
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { extractEnvRefs, parseAndValidateConfig, resolveConfigSource } from "./src/config.js";
import { parseEnvContent } from "./src/utils/env.js";

const REPO_ROOT = dirname(fileURLToPath(import.meta.url));

const USAGE = `Usage: node sync-secrets-and-vars.js [options]

Validates accounts.yaml and syncs to GitHub Actions via \`gh\`:
  - [var]    BILLING_CONFIG_YAML   (contents of accounts.yaml, unless --skip-config)
  - [secret] BILLING_SECRETS_JSON  (JSON map of referenced *Env values from .env)
  - [secret] SLACK_WEBHOOK_URL     (from .env)

Options:
  -c, --config <path>     Path to accounts.yaml (defaults to ./accounts.yaml or ./accounts.yml)
  -f, --file <path>       Path to .env file (default: .env)
  -R, --repo <owner/repo> Target GitHub repository
  -e, --env <name>        Target GitHub Actions environment
      --dry-run           Print planned actions without calling gh (never prints secret values)
      --include-disabled  Include *Env variables referenced only by disabled accounts
      --skip-config       Do not upload BILLING_CONFIG_YAML (e.g. if accounts.yaml is committed)
      --allow-missing     Proceed even if some enabled accounts are missing values in .env
  -h, --help              Show this help message`;

/**
 * Build the upload plan from a validated config, raw YAML text, and parsed .env entries.
 */
export function planSync(
  config,
  yamlText,
  envEntries,
  { includeDisabled = false, skipConfig = false } = {}
) {
  const envMap = new Map(envEntries);
  const actions = [];
  const missingRequired = [];

  if (!skipConfig) {
    actions.push({
      name: "BILLING_CONFIG_YAML",
      target: "variable",
      value: yamlText,
      status: "set",
      detail: `${config.accounts.length} account(s)`,
    });
  } else {
    actions.push({
      name: "BILLING_CONFIG_YAML",
      target: "variable",
      value: "",
      status: "skip",
      reason: "--skip-config",
    });
  }

  const refs = extractEnvRefs(config, { includeDisabled });
  const bundle = {};
  for (const ref of refs) {
    const val = (envMap.get(ref.envName) ?? "").trim();
    if (val) {
      bundle[ref.envName] = val;
    } else if (ref.required && ref.anyEnabled) {
      missingRequired.push(ref.envName);
    }
  }

  const bundleKeys = Object.keys(bundle);
  if (bundleKeys.length > 0) {
    actions.push({
      name: "BILLING_SECRETS_JSON",
      target: "secret",
      value: JSON.stringify(bundle),
      status: "set",
      keys: bundleKeys,
      detail: `${bundleKeys.length} key(s): ${bundleKeys.join(", ")}`,
    });
  } else {
    actions.push({
      name: "BILLING_SECRETS_JSON",
      target: "secret",
      value: "",
      status: "skip",
      reason: "no referenced secret values found",
    });
  }

  const slackWebhook = (envMap.get("SLACK_WEBHOOK_URL") ?? "").trim();
  if (slackWebhook) {
    actions.push({
      name: "SLACK_WEBHOOK_URL",
      target: "secret",
      value: slackWebhook,
      status: "set",
    });
  } else {
    actions.push({
      name: "SLACK_WEBHOOK_URL",
      target: "secret",
      value: "",
      status: "skip",
      reason: "empty value",
    });
  }

  if (config.defaults.monthlyBudgetUsd === null) {
    const budget = (envMap.get("MONTHLY_BUDGET_USD") ?? "").trim();
    if (budget) {
      actions.push({
        name: "MONTHLY_BUDGET_USD",
        target: "variable",
        value: budget,
        status: "set",
      });
    }
  }

  return { actions, missingRequired };
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const {
    baseDir = REPO_ROOT,
    env = process.env,
    fileExists = existsSync,
    readFile = (p) => readFileSync(p, "utf8"),
    doResolveConfig = resolveConfigSource,
    runGh = (args, input) => spawnSync("gh", args, { input, encoding: "utf8" }),
    stdout = (msg) => process.stdout.write(`${msg}\n`),
    stderr = (msg) => process.stderr.write(`${msg}\n`),
  } = deps;

  let opts;
  try {
    ({ values: opts } = parseArgs({
      args: argv,
      options: {
        config: { type: "string", short: "c" },
        file: { type: "string", short: "f", default: ".env" },
        repo: { type: "string", short: "R" },
        env: { type: "string", short: "e" },
        "dry-run": { type: "boolean", default: false },
        "include-disabled": { type: "boolean", default: false },
        "skip-config": { type: "boolean", default: false },
        "allow-missing": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
    }));
  } catch (err) {
    stderr(`Error: ${err?.message || String(err)}`);
    return 1;
  }

  if (opts.help) {
    stdout(USAGE);
    return 0;
  }

  let resolvedConfig;
  let config;
  try {
    resolvedConfig = doResolveConfig({ configPath: opts.config || null, env, baseDir });
    config = parseAndValidateConfig(resolvedConfig.text, { source: resolvedConfig.source });
  } catch (err) {
    stderr(`Error: ${err?.message || String(err)}`);
    return 1;
  }

  const envPath = resolve(baseDir, opts.file);
  if (!fileExists(envPath)) {
    stderr(`File not found: ${opts.file} (run \`npm run env:init\` to create it from accounts.yaml)`);
    return 1;
  }

  const envEntries = parseEnvContent(readFile(envPath));
  const { actions, missingRequired } = planSync(config, resolvedConfig.text, envEntries, {
    includeDisabled: opts["include-disabled"],
    skipConfig: opts["skip-config"],
  });

  if (missingRequired.length > 0) {
    const level = opts["allow-missing"] ? "WARN " : "ERROR";
    const msg = `${level} Missing required value(s) in ${opts.file}: ${missingRequired.join(", ")}`;
    stderr(msg);
    if (!opts["allow-missing"]) {
      stderr("Fill them in or re-run with --allow-missing to sync anyway.");
      return 1;
    }
  }

  let failed = 0;

  for (const action of actions) {
    const tag = action.target === "variable" ? "[var]" : "[secret]";
    const suffix = action.detail ? ` (${action.detail})` : "";

    if (action.status === "skip") {
      stdout(`SKIP  ${tag} ${action.name} (${action.reason})`);
      continue;
    }

    if (opts["dry-run"]) {
      stdout(`DRY   ${tag} ${action.name}${suffix}`);
      continue;
    }

    const ghArgs = [action.target, "set", action.name];
    if (opts.repo) ghArgs.push("--repo", opts.repo);
    if (opts.env) ghArgs.push("--env", opts.env);

    const res = runGh(ghArgs, action.value);
    if (res.error) {
      stderr(`ERROR ${tag} ${action.name}: ${res.error.message}`);
      return 1;
    }
    if (res.status !== 0) {
      stderr(
        `ERROR ${tag} ${action.name}: ${(res.stderr || res.stdout || `gh ${action.target} set failed`).trim()}`
      );
      failed++;
    } else {
      stdout(`SET   ${tag} ${action.name}${suffix}`);
    }
  }

  return failed > 0 ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await main();
  process.exit(code);
}
