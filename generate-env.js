#!/usr/bin/env node
/**
 * Extract all referenced *Env variables from accounts.yaml and generate a
 * commented .env.example or safely merge into an existing .env file.
 *
 * Uses only Node.js built-ins (Node 20+).
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { extractEnvRefs, parseAndValidateConfig, resolveConfigSource } from "./src/config.js";
import { parseEnvContent } from "./src/utils/env.js";

const REPO_ROOT = dirname(fileURLToPath(import.meta.url));

const USAGE = `Usage: node generate-env.js [options]

Extract all referenced *Env variables from accounts.yaml and write a commented
.env or .env.example file.

Options:
  -c, --config <path>     Path to accounts.yaml (defaults to ./accounts.yaml or ./accounts.yml)
  -o, --out <path>        Output file path (default: .env.example)
      --merge             Preserve existing values when updating an existing output file
      --force             Overwrite existing output file without preserving values
      --include-disabled  Uncomment variables used only by disabled accounts
      --dry-run           Print generated file to stdout without writing
  -h, --help              Show this help message`;

function formatEnvValue(val) {
  if (val === undefined || val === null || val === "") return "";
  const str = String(val);
  if (/[\s#"'\\]/.test(str)) {
    return JSON.stringify(str);
  }
  return str;
}

/**
 * Render commented dotenv contents from a validated config and optional existing env map.
 */
export function generateEnvContent(
  config,
  { existingValues = new Map(), includeDisabled = false, sourceLabel = null } = {}
) {
  const refs = extractEnvRefs(config, { includeDisabled: true });
  const label = sourceLabel || basename(config.source || "accounts.yaml");
  const lines = [
    `# Generated from ${label} by generate-env.js`,
    "# Fill in secret values below. Never commit .env to version control.",
    "",
  ];

  // Group extracted env vars by provider category while preserving first-seen order
  const byCategory = new Map();
  for (const ref of refs) {
    if (!byCategory.has(ref.category)) byCategory.set(ref.category, []);
    byCategory.get(ref.category).push(ref);
  }

  const emittedKeys = new Set();

  for (const [category, categoryRefs] of byCategory.entries()) {
    lines.push(`# --- ${category} ---`);
    for (const ref of categoryRefs) {
      const disabledOnly = !ref.anyEnabled;
      const usedByText = ref.usedBy
        .map((u) => {
          const disabledSuffix = !disabledOnly && !u.enabled ? " (disabled)" : "";
          return `${u.name} [${u.id}]${disabledSuffix}`;
        })
        .join(", ");

      const prefix = disabledOnly ? "# [disabled] " : "# ";
      if (ref.usedBy.length > 1) {
        lines.push(`${prefix}Used by: ${usedByText}`);
        lines.push(`# ${ref.description}`);
      } else {
        lines.push(`${prefix}${usedByText} — ${ref.description}`);
      }

      const existingVal = existingValues.has(ref.envName) ? existingValues.get(ref.envName) : "";
      const formattedVal = formatEnvValue(existingVal);
      if (disabledOnly && !includeDisabled && !existingVal) {
        lines.push(`# ${ref.envName}=`);
      } else {
        lines.push(`${ref.envName}=${formattedVal}`);
      }
      emittedKeys.add(ref.envName);
      lines.push("");
    }
  }

  lines.push("# --- Notifications & Budget ---");
  lines.push("# Slack Incoming Webhook URL (https://api.slack.com/messaging/webhooks)");
  const slackVal = formatEnvValue(existingValues.get("SLACK_WEBHOOK_URL") ?? "");
  lines.push(`SLACK_WEBHOOK_URL=${slackVal}`);
  emittedKeys.add("SLACK_WEBHOOK_URL");

  if (config.defaults.monthlyBudgetUsd === null) {
    lines.push("# Optional monthly budget warning threshold in USD (can also be set in accounts.yaml defaults.monthlyBudgetUsd)");
    const budgetVal = formatEnvValue(existingValues.get("MONTHLY_BUDGET_USD") ?? "");
    if (budgetVal) {
      lines.push(`MONTHLY_BUDGET_USD=${budgetVal}`);
    } else {
      lines.push("# MONTHLY_BUDGET_USD=");
    }
    emittedKeys.add("MONTHLY_BUDGET_USD");
  }

  // Preserve any extra user-defined keys present in an existing .env file when merging
  const extraEntries = [...existingValues.entries()].filter(([k]) => !emittedKeys.has(k));
  if (extraEntries.length > 0) {
    lines.push("");
    lines.push("# --- Preserved extra variables ---");
    for (const [k, v] of extraEntries) {
      lines.push(`${k}=${formatEnvValue(v)}`);
    }
  }

  return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const {
    baseDir = REPO_ROOT,
    env = process.env,
    fileExists = existsSync,
    readFile = (p) => readFileSync(p, "utf8"),
    writeFile = (p, content) => writeFileSync(p, content, "utf8"),
    doResolveConfig = resolveConfigSource,
    stdout = (msg) => process.stdout.write(`${msg}\n`),
    stderr = (msg) => process.stderr.write(`${msg}\n`),
  } = deps;

  let opts;
  try {
    ({ values: opts } = parseArgs({
      args: argv,
      options: {
        config: { type: "string", short: "c" },
        out: { type: "string", short: "o", default: ".env.example" },
        merge: { type: "boolean", default: false },
        force: { type: "boolean", default: false },
        "include-disabled": { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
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

  let config;
  try {
    const resolved = doResolveConfig({ configPath: opts.config || null, env, baseDir });
    config = parseAndValidateConfig(resolved.text, { source: resolved.source });
  } catch (err) {
    stderr(`Error: ${err?.message || String(err)}`);
    return 1;
  }

  const outPath = resolve(baseDir, opts.out);
  const exists = fileExists(outPath);

  if (exists && !opts.merge && !opts.force && !opts["dry-run"]) {
    stderr(
      `Error: ${opts.out} already exists. Pass --merge to preserve existing values or --force to overwrite.`
    );
    return 1;
  }

  let existingValues = new Map();
  if (exists && opts.merge) {
    existingValues = new Map(parseEnvContent(readFile(outPath)));
  }

  const content = generateEnvContent(config, {
    existingValues,
    includeDisabled: opts["include-disabled"],
  });

  if (opts["dry-run"]) {
    stdout(content.trimEnd());
    return 0;
  }

  writeFile(outPath, content);
  const mode = exists && opts.merge ? "Merged" : "Wrote";
  const count = extractEnvRefs(config, { includeDisabled: opts["include-disabled"] }).length;
  stdout(`${mode} ${opts.out} (${count} provider variable(s) + SLACK_WEBHOOK_URL).`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await main();
  process.exit(code);
}
