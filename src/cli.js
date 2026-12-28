/**
 * CLI entrypoint logic for daily-tally.js.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  createSecretStore,
  extractEnvRefs,
  parseAndValidateConfig,
  resolveConfigSource,
} from "./config.js";
import { formatConsoleSummary } from "./formatters/console.js";
import { buildSlackPayload, postToSlack } from "./formatters/slack.js";
import { getProvider, normalizeProviderType } from "./providers/index.js";
import { runAccountChecks } from "./runner.js";
import { parseIsoDate, todayUtcDate } from "./utils/date.js";
import { loadEnvFile } from "./utils/env.js";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const HELP_TEXT = `Usage: node daily-tally.js [options]

Options:
  -c, --config PATH        Path to accounts.yaml (defaults to BILLING_CONFIG_YAML or ./accounts.yaml)
      --env-file PATH      Path to .env file (defaults to .env in repo root)
      --date YYYY-MM-DD    Target date in UTC (defaults to today UTC)
      --dry-run            Print tally without posting to Slack
      --json               Print full Slack Block Kit JSON payload (with --dry-run)
      --quiet              Suppress console summary output
      --account ID,...     Filter to specific account ID(s) (comma-separated)
      --provider TYPE,...  Filter to specific provider(s) (cloudflare, githubPersonal, githubOrg, blacksmith)
      --group NAME,...     Filter to specific group(s) (comma-separated, case-insensitive)
      --concurrency N      Override max concurrent checks (1-20)
      --show-skipped       Include disabled/skipped accounts in Slack & console output
      --list-accounts      List configured accounts and credential status without making API calls
      --validate           Validate YAML config and required credentials, then exit
      --needs-blacksmith   Print "true" if any enabled Blacksmith account is configured, else "false"
  -h, --help               Show this help message
`;

function parseCsvFlag(raw) {
  if (!raw) return [];
  return String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseBudget(raw) {
  if (raw === undefined || raw === null || !String(raw).trim()) return null;
  const val = Number(String(raw).trim());
  if (!Number.isFinite(val)) {
    throw new Error(`Invalid MONTHLY_BUDGET_USD value: ${JSON.stringify(raw)}`);
  }
  return val > 0 ? val : null;
}

export function filterAccounts(accounts, { accountIds = [], providers = [], groups = [] } = {}) {
  const idSet = new Set(accountIds);
  const providerSet = new Set();
  for (const p of providers) {
    const normalized = normalizeProviderType(p);
    if (!normalized) {
      throw new Error(
        `Unknown --provider "${p}" (expected: cloudflare, githubPersonal, githubOrg, blacksmith)`
      );
    }
    providerSet.add(normalized);
  }
  const groupSet = new Set(groups.map((g) => g.toLowerCase()));

  return accounts.filter((acc) => {
    if (idSet.size > 0 && !idSet.has(acc.id)) return false;
    if (providerSet.size > 0 && !providerSet.has(acc.provider)) return false;
    if (groupSet.size > 0 && !groupSet.has((acc.group || "").toLowerCase())) return false;
    return true;
  });
}

function formatAccountListing(accounts, secrets) {
  if (accounts.length === 0) return "No accounts configured.";
  const lines = [];
  for (const acc of accounts) {
    const provider = getProvider(acc.provider);
    const refs = provider ? provider.getReferencedEnvVars(acc) : [];
    const credParts = refs.map((r) => {
      const src = secrets.sourceOf(r.envName);
      return `${r.envName}:${src === "missing" ? "MISSING" : "OK"}`;
    });
    const status = acc.enabled ? "enabled" : "disabled";
    const groupPart = acc.group ? ` | group=${acc.group}` : "";
    const credPart = credParts.length > 0 ? ` | ${credParts.join(", ")}` : "";
    lines.push(`- [${status}] ${acc.id} (${acc.provider}) "${acc.name}"${groupPart}${credPart}`);
  }
  return lines.join("\n");
}

function checkMissingCredentials(accounts, secrets) {
  const missing = [];
  for (const acc of accounts) {
    if (!acc.enabled) continue;
    const provider = getProvider(acc.provider);
    if (!provider) continue;
    for (const ref of provider.getReferencedEnvVars(acc)) {
      if (ref.required && !secrets.has(ref.envName)) {
        missing.push(`${acc.id} (${acc.name}): missing required env var ${ref.envName}`);
      }
    }
  }
  return missing;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const stdout = deps.stdout ?? ((msg) => process.stdout.write(`${msg}\n`));
  const stderr = deps.stderr ?? ((msg) => process.stderr.write(`${msg}\n`));
  const env = deps.env ?? process.env;
  const baseDir = deps.baseDir ?? REPO_ROOT;
  const doLoadEnv = deps.loadEnvFile ?? ((p) => loadEnvFile(p, env));
  const doResolveConfig = deps.resolveConfigSource ?? resolveConfigSource;
  const doRunChecks = deps.runAccountChecks ?? runAccountChecks;
  const doPostToSlack = deps.postToSlack ?? postToSlack;

  let parsedArgs;
  try {
    parsedArgs = parseArgs({
      args: argv,
      options: {
        config: { type: "string", short: "c" },
        "env-file": { type: "string" },
        date: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        quiet: { type: "boolean", default: false },
        account: { type: "string" },
        provider: { type: "string" },
        group: { type: "string" },
        concurrency: { type: "string" },
        "show-skipped": { type: "boolean", default: false },
        "list-accounts": { type: "boolean", default: false },
        validate: { type: "boolean", default: false },
        "needs-blacksmith": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
    });
  } catch (err) {
    stderr(`Error: ${err?.message || String(err)}`);
    return 1;
  }

  const values = parsedArgs.values;
  if (values.help) {
    stdout(HELP_TEXT.trimEnd());
    return 0;
  }

  doLoadEnv(values["env-file"] || join(baseDir, ".env"));

  let config;
  let secrets;
  try {
    const resolved = doResolveConfig({ configPath: values.config || null, env, baseDir });
    config = parseAndValidateConfig(resolved.text, { source: resolved.source });
    secrets = createSecretStore(env);
  } catch (err) {
    stderr(`Error: ${err?.message || String(err)}`);
    return 1;
  }

  let selectedAccounts;
  try {
    selectedAccounts = filterAccounts(config.accounts, {
      accountIds: parseCsvFlag(values.account),
      providers: parseCsvFlag(values.provider),
      groups: parseCsvFlag(values.group),
    });
  } catch (err) {
    stderr(`Error: ${err?.message || String(err)}`);
    return 1;
  }

  if (values["needs-blacksmith"]) {
    const needed = selectedAccounts.some((acc) => acc.provider === "blacksmith" && acc.enabled);
    stdout(needed ? "true" : "false");
    return 0;
  }

  if (values["list-accounts"]) {
    stdout(`Config: ${config.source}`);
    stdout(formatAccountListing(selectedAccounts, secrets));
    return 0;
  }

  if (values.validate) {
    const missing = checkMissingCredentials(selectedAccounts, secrets);
    if (missing.length > 0) {
      stderr(`Validation failed (${missing.length} missing credential(s)):`);
      for (const item of missing) stderr(`  - ${item}`);
      return 1;
    }
    const enabledCount = selectedAccounts.filter((a) => a.enabled).length;
    stdout(
      `Configuration valid (${config.source}): ${selectedAccounts.length} account(s), ${enabledCount} enabled.`
    );
    return 0;
  }

  let asOf;
  try {
    asOf = values.date ? parseIsoDate(values.date) : todayUtcDate();
  } catch (err) {
    stderr(`Error: ${err?.message || String(err)}`);
    return 1;
  }

  let monthlyBudget = config.defaults.monthlyBudgetUsd;
  if (monthlyBudget === null && env.MONTHLY_BUDGET_USD) {
    try {
      monthlyBudget = parseBudget(env.MONTHLY_BUDGET_USD);
    } catch (err) {
      stderr(`Error: ${err?.message || String(err)}`);
      return 1;
    }
  }

  let concurrency = config.defaults.concurrency;
  if (values.concurrency !== undefined) {
    const n = Number(values.concurrency);
    if (!Number.isInteger(n) || n < 1 || n > 20) {
      stderr(`Error: invalid --concurrency '${values.concurrency}' (expected integer 1-20)`);
      return 1;
    }
    concurrency = n;
  }

  const allEnvKeys = extractEnvRefs(config, { includeDisabled: true }).map((r) => r.envName);
  const secretValues = secrets.allSecretValues(allEnvKeys);
  const ctx = {
    asOf,
    secrets,
    env,
    httpGetJson: deps.httpGetJson,
    spawnSync: deps.spawnSync,
  };

  const results = await doRunChecks(selectedAccounts, ctx, { concurrency, secretValues });
  const showSkipped = values["show-skipped"] || config.defaults.showSkipped;
  const payload = buildSlackPayload(results, asOf, {
    monthlyBudget,
    groupBy: config.defaults.groupBy,
    showSkipped,
  });

  if (values["dry-run"]) {
    if (!values.quiet) {
      if (values.json) {
        stdout(JSON.stringify(payload, null, 2));
      } else {
        stdout(formatConsoleSummary(results, payload, { showSkipped: true }));
      }
    }
    return 0;
  }

  const webhookUrl = secrets.get("SLACK_WEBHOOK_URL");
  if (!webhookUrl) {
    stderr("Error: SLACK_WEBHOOK_URL is required unless --dry-run is set.");
    return 1;
  }

  try {
    await doPostToSlack(webhookUrl, payload);
  } catch (err) {
    stderr(`Error posting to Slack: ${err?.message || String(err)}`);
    return 1;
  }

  if (!values.quiet) {
    stdout(formatConsoleSummary(results, payload, { showSkipped: true }));
    stdout("Posted daily billing tally to Slack.");
  }
  return 0;
}
