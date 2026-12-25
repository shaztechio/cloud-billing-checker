#!/usr/bin/env node
/**
 * Daily billing tally for Cloudflare, GitHub (personal & org), and Blacksmith.sh -> Slack.
 *
 * Uses only Node.js built-ins (Node 20+).
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const COST_KEYS = ["cost", "estimated_cost", "total_cost", "cost_usd", "amount"];
const LABEL_KEYS = ["runner_type", "sku", "name", "type"];
const LIST_KEYS = ["data", "items", "usage"];
const INACTIVE_SUBSCRIPTION_STATES = new Set(["canceled", "cancelled", "expired"]);

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

function makeResult(overrides) {
  return {
    name: "",
    mtdCost: 0,
    yesterdayCost: null,
    fixedMonthlyCost: 0,
    breakdown: {},
    currency: "USD",
    notes: [],
    error: null,
    skipped: false,
    ...overrides,
  };
}

/**
 * Load KEY=VALUE pairs from a .env file without overriding existing env vars.
 */
export function loadEnvFile(filePath, env = process.env) {
  if (!existsSync(filePath)) return;
  const content = readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (key && !(key in env)) {
      env[key] = value;
    }
  }
}

function isTruthy(value, defaultValue = true) {
  if (value === undefined || value === null) return defaultValue;
  return !["0", "false", "no", "off", ""].includes(String(value).trim().toLowerCase());
}

function toNumber(value) {
  if (value === null || value === undefined || typeof value === "boolean") return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function extractFirstNumber(row, keys) {
  for (const key of keys) {
    if (key in row && row[key] !== null && row[key] !== undefined && typeof row[key] !== "boolean") {
      const n = Number(row[key]);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

function extractFirstString(row, keys, fallback) {
  for (const key of keys) {
    if (row[key]) return String(row[key]);
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// UTC-safe date utilities
// ---------------------------------------------------------------------------

function formatDateParts(year, month, day) {
  const mm = String(month).padStart(2, "0");
  const dd = String(day).padStart(2, "0");
  return { year, month, day, iso: `${year}-${mm}-${dd}` };
}

export function parseIsoDate(str) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(str).trim());
  if (!match) {
    throw new Error(`invalid --date '${str}' (expected YYYY-MM-DD)`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    throw new Error(`invalid --date '${str}' (calendar date does not exist)`);
  }
  return formatDateParts(year, month, day);
}

export function todayUtcDate() {
  const now = new Date();
  return formatDateParts(now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate());
}

export function yesterdayOf(dateObj) {
  const d = new Date(Date.UTC(dateObj.year, dateObj.month - 1, dateObj.day - 1));
  return formatDateParts(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

export function monthStartOf(dateObj) {
  return formatDateParts(dateObj.year, dateObj.month, 1);
}

export function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// ---------------------------------------------------------------------------
// HTTP helper
// ---------------------------------------------------------------------------

export async function httpGetJson(url, headers = {}, timeoutMs = 30000) {
  let resp;
  try {
    resp = await fetch(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(`Network error: ${err?.message || String(err)}`);
  }

  const text = await resp.text();
  if (!resp.ok) {
    const snippet = text.slice(0, 300).trim();
    throw new Error(`HTTP ${resp.status}:${snippet ? ` ${snippet}` : ""}`);
  }
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid JSON response: ${err?.message || String(err)}`);
  }
}

// ---------------------------------------------------------------------------
// Cloudflare
// ---------------------------------------------------------------------------

export function parseCloudflareBillableUsage(payload, monthStart, yesterday) {
  const rows = Array.isArray(payload?.result) ? payload.result : [];
  let mtdCost = 0;
  let yesterdayCost = 0;
  const breakdown = {};
  let currency = "USD";

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const cost = toNumber(row.ContractedCost);
    const start = String(row.ChargePeriodStart || "").slice(0, 10);
    const service = String(row.ServiceName || row.ServiceFamilyName || "Other");
    if (row.BillingCurrency) currency = String(row.BillingCurrency);

    if (start >= monthStart.iso) {
      mtdCost += cost;
      breakdown[service] = (breakdown[service] || 0) + cost;
    }
    if (start === yesterday.iso) {
      yesterdayCost += cost;
    }
  }

  return { mtdCost, yesterdayCost, breakdown, currency };
}

export function parseCloudflareSubscriptions(payload) {
  const raw = payload?.result;
  let items = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (raw && typeof raw === "object") {
    items = [raw];
  } else {
    return 0;
  }

  let monthlyTotal = 0;
  for (const sub of items) {
    if (!sub || typeof sub !== "object") continue;
    const state = String(sub.state || "").trim().toLowerCase();
    if (INACTIVE_SUBSCRIPTION_STATES.has(state)) continue;
    const price = toNumber(sub.price);
    if (price <= 0) continue;
    const freq = String(sub.frequency || "monthly").trim().toLowerCase();
    if (freq === "yearly") {
      monthlyTotal += price / 12;
    } else if (freq === "quarterly") {
      monthlyTotal += price / 3;
    } else if (freq === "weekly") {
      monthlyTotal += (price * 52) / 12;
    } else {
      monthlyTotal += price;
    }
  }
  return monthlyTotal;
}

export async function fetchCloudflare(asOf, env = process.env, getJson = httpGetJson) {
  const name = "Cloudflare";
  const token = (env.CLOUDFLARE_API_TOKEN || "").trim();
  const accountId = (env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  if (!token || !accountId) {
    return makeResult({
      name,
      skipped: true,
      notes: ["Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID to enable"],
    });
  }

  const monthStart = monthStartOf(asOf);
  const yesterday = yesterdayOf(asOf);
  const queryStart = monthStart.iso <= yesterday.iso ? monthStart.iso : yesterday.iso;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    "User-Agent": "daily-billing-tally",
  };
  const baseUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}`;
  const usageUrl = `${baseUrl}/billable-usage?from=${queryStart}&to=${asOf.iso}`;

  let parsed;
  try {
    const payload = await getJson(usageUrl, headers);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("Unexpected billable-usage response format");
    }
    parsed = parseCloudflareBillableUsage(payload, monthStart, yesterday);
  } catch (err) {
    return makeResult({ name, error: err?.message || String(err) });
  }

  const result = makeResult({
    name,
    mtdCost: parsed.mtdCost,
    yesterdayCost: parsed.yesterdayCost,
    breakdown: parsed.breakdown,
    currency: parsed.currency,
  });

  if (isTruthy(env.CLOUDFLARE_INCLUDE_SUBSCRIPTIONS, true)) {
    try {
      const subPayload = await getJson(`${baseUrl}/subscriptions`, headers);
      if (subPayload && typeof subPayload === "object" && !Array.isArray(subPayload)) {
        result.fixedMonthlyCost = parseCloudflareSubscriptions(subPayload);
      } else {
        result.notes.push("fixed subscriptions unavailable");
      }
    } catch {
      result.notes.push("fixed subscriptions unavailable");
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// GitHub (Personal & Organization)
// ---------------------------------------------------------------------------

export function parseGitHubUsage(payload, yesterday) {
  const items = Array.isArray(payload?.usageItems) ? payload.usageItems : [];
  let mtdCost = 0;
  let yesterdayCost = 0;
  const breakdown = {};

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const net = toNumber(item.netAmount);
    mtdCost += net;
    const product = String(item.product || item.sku || "Other");
    breakdown[product] = (breakdown[product] || 0) + net;
    const itemDate = String(item.date || "").slice(0, 10);
    if (itemDate === yesterday.iso) {
      yesterdayCost += net;
    }
  }

  return { mtdCost, yesterdayCost, breakdown };
}

function githubUsageUrl(scope, account, year, month, day = null) {
  const encoded = encodeURIComponent(account);
  let base;
  if (scope === "user") {
    base = `https://api.github.com/users/${encoded}/settings/billing/usage`;
  } else if (scope === "org") {
    base = `https://api.github.com/organizations/${encoded}/settings/billing/usage`;
  } else {
    throw new Error(`Unsupported GitHub scope: ${scope}`);
  }
  const params = new URLSearchParams({ year: String(year), month: String(month) });
  if (day !== null) params.set("day", String(day));
  return `${base}?${params.toString()}`;
}

export async function fetchGitHubBilling(
  scope,
  account,
  token,
  displayName,
  asOf,
  getJson = httpGetJson
) {
  if (!token || !account) {
    const envHint =
      scope === "user"
        ? "Set GITHUB_PERSONAL_USER and GITHUB_PERSONAL_TOKEN to enable"
        : scope === "org"
          ? "Set GITHUB_ORG and GITHUB_ORG_TOKEN to enable"
          : `Set token and account to enable ${displayName}`;
    return makeResult({
      name: displayName,
      skipped: true,
      notes: [envHint],
    });
  }

  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "daily-billing-tally",
  };
  const yesterday = yesterdayOf(asOf);

  try {
    const mtdUrl = githubUsageUrl(scope, account, asOf.year, asOf.month);
    const payload = await getJson(mtdUrl, headers);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("Unexpected GitHub billing response format");
    }
    const parsed = parseGitHubUsage(payload, yesterday);
    let yesterdayCost = parsed.yesterdayCost;

    // On day 1 of the month, yesterday belongs to the previous month.
    if (asOf.day === 1) {
      const yUrl = githubUsageUrl(scope, account, yesterday.year, yesterday.month, yesterday.day);
      const yPayload = await getJson(yUrl, headers);
      if (yPayload && typeof yPayload === "object" && !Array.isArray(yPayload)) {
        yesterdayCost = parseGitHubUsage(yPayload, yesterday).mtdCost;
      }
    }

    return makeResult({
      name: displayName,
      mtdCost: parsed.mtdCost,
      yesterdayCost,
      breakdown: parsed.breakdown,
      currency: "USD",
    });
  } catch (err) {
    return makeResult({ name: displayName, error: err?.message || String(err) });
  }
}

export function fetchGitHubPersonal(asOf, env = process.env, getJson = httpGetJson) {
  const account = (env.GITHUB_PERSONAL_USER || "").trim();
  const token = (env.GITHUB_PERSONAL_TOKEN || "").trim() || (env.GITHUB_TOKEN || "").trim();
  const displayName = account ? `GitHub Personal (${account})` : "GitHub Personal";
  return fetchGitHubBilling("user", account, token, displayName, asOf, getJson);
}

export function fetchGitHubOrg(asOf, env = process.env, getJson = httpGetJson) {
  const account = (env.GITHUB_ORG || "").trim();
  const token = (env.GITHUB_ORG_TOKEN || "").trim() || (env.GITHUB_TOKEN || "").trim();
  const displayName = account ? `GitHub Org (${account})` : "GitHub Org";
  return fetchGitHubBilling("org", account, token, displayName, asOf, getJson);
}

// ---------------------------------------------------------------------------
// Blacksmith.sh (CLI)
// ---------------------------------------------------------------------------

export function parseBlacksmithUsage(payload) {
  let rows = null;
  if (Array.isArray(payload)) {
    rows = payload;
  } else if (payload && typeof payload === "object") {
    for (const key of LIST_KEYS) {
      if (Array.isArray(payload[key])) {
        rows = payload[key];
        break;
      }
    }
    if (rows === null) {
      const scalar = extractFirstNumber(payload, COST_KEYS);
      if (scalar !== null) {
        return { total: scalar, breakdown: scalar ? { Compute: scalar } : {} };
      }
      return { total: 0, breakdown: {} };
    }
  } else {
    return { total: 0, breakdown: {} };
  }

  let total = 0;
  const breakdown = {};
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const cost = extractFirstNumber(row, COST_KEYS) || 0;
    const label = extractFirstString(row, LABEL_KEYS, "Compute");
    total += cost;
    breakdown[label] = (breakdown[label] || 0) + cost;
  }
  return { total, breakdown };
}

export function parseBlacksmithStorage(payload) {
  if (Array.isArray(payload)) {
    return payload.reduce(
      (sum, row) => sum + (row && typeof row === "object" ? extractFirstNumber(row, COST_KEYS) || 0 : 0),
      0
    );
  }
  if (payload && typeof payload === "object") {
    const scalar = extractFirstNumber(payload, COST_KEYS);
    if (scalar !== null) return scalar;
    for (const key of LIST_KEYS) {
      if (Array.isArray(payload[key])) {
        return payload[key].reduce(
          (sum, row) => sum + (row && typeof row === "object" ? extractFirstNumber(row, COST_KEYS) || 0 : 0),
          0
        );
      }
    }
  }
  return 0;
}

function runBlacksmithJson(bin, args, env, timeoutMs = 60000, runSpawn = spawnSync) {
  const proc = runSpawn(bin, args, {
    encoding: "utf8",
    env,
    timeout: timeoutMs,
  });
  if (proc.error) {
    throw proc.error;
  }
  if (proc.status !== 0) {
    const err = (proc.stderr || proc.stdout || `exit code ${proc.status}`).trim();
    throw new Error(err.slice(0, 300));
  }
  const stdout = (proc.stdout || "").trim();
  if (!stdout) return {};
  try {
    return JSON.parse(stdout);
  } catch (err) {
    throw new Error(`Invalid JSON from blacksmith CLI: ${err?.message || String(err)}`);
  }
}

export function fetchBlacksmith(asOf, env = process.env, runSpawn = spawnSync) {
  const name = "Blacksmith.sh";
  if (!isTruthy(env.BLACKSMITH_ENABLED, true)) {
    return makeResult({ name, skipped: true, notes: ["Disabled via BLACKSMITH_ENABLED"] });
  }

  const bin = (env.BLACKSMITH_BIN || "blacksmith").trim() || "blacksmith";
  const childEnv = { ...env };
  const apiToken = (env.BLACKSMITH_API_TOKEN || "").trim();
  if (apiToken) childEnv.BLACKSMITH_API_TOKEN = apiToken;

  const notes = [];
  const org = (env.BLACKSMITH_ORG || env.GITHUB_ORG || "").trim();
  if (apiToken && org) {
    const login = runSpawn(
      bin,
      ["auth", "login", "--api-token", "-", "--non-interactive", "--organization", org],
      { encoding: "utf8", input: `${apiToken}\n`, env: childEnv, timeout: 30000 }
    );
    if (login.error?.code === "ENOENT") {
      return makeResult({
        name,
        error: "blacksmith CLI not found on PATH (install: curl -fsSL https://get.blacksmith.sh | sh)",
      });
    }
    if (login.error || login.status !== 0) {
      notes.push("non-interactive org login skipped");
    }
  }

  let mtdCost;
  let breakdown;
  let yesterdayCost;
  try {
    const mtdPayload = runBlacksmithJson(
      bin,
      ["usage", "--since", `${asOf.day}d`, "--breakdown-by", "runner_type", "--format", "json"],
      childEnv,
      60000,
      runSpawn
    );
    ({ total: mtdCost, breakdown } = parseBlacksmithUsage(mtdPayload));

    const yPayload = runBlacksmithJson(
      bin,
      ["usage", "--since", "1d", "--breakdown-by", "runner_type", "--format", "json"],
      childEnv,
      60000,
      runSpawn
    );
    ({ total: yesterdayCost } = parseBlacksmithUsage(yPayload));
  } catch (err) {
    if (err?.code === "ENOENT") {
      return makeResult({
        name,
        error: "blacksmith CLI not found on PATH (install: curl -fsSL https://get.blacksmith.sh | sh)",
      });
    }
    return makeResult({ name, error: err?.message || String(err) });
  }

  try {
    const storagePayload = runBlacksmithJson(
      bin,
      ["usage", "storage", "--since", `${asOf.day}d`, "--format", "json"],
      childEnv,
      60000,
      runSpawn
    );
    const storageCost = parseBlacksmithStorage(storagePayload);
    if (storageCost > 0) {
      mtdCost += storageCost;
      const key = "Storage (Sticky Disks/Cache)";
      breakdown[key] = (breakdown[key] || 0) + storageCost;
    }
  } catch {
    notes.push("storage usage unavailable");
  }

  return makeResult({
    name,
    mtdCost,
    yesterdayCost,
    breakdown,
    currency: "USD",
    notes,
  });
}

// ---------------------------------------------------------------------------
// Summary & Slack Formatting
// ---------------------------------------------------------------------------

function fmtMoney(amount, currency = "USD") {
  const formatted = Number(amount).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return currency === "USD" ? `$${formatted}` : `${currency} ${formatted}`;
}

export function computeSummary(results, asOf) {
  const active = results.filter((r) => !r.error && !r.skipped);
  const mtdMetered = active.reduce((sum, r) => sum + r.mtdCost, 0);
  const fixedMonthly = active.reduce((sum, r) => sum + r.fixedMonthlyCost, 0);
  const mtdTotal = mtdMetered + fixedMonthly;

  const yValues = active
    .map((r) => r.yesterdayCost)
    .filter((v) => v !== null && v !== undefined);
  const yesterdayTotal = yValues.length > 0 ? yValues.reduce((sum, v) => sum + v, 0) : null;

  const totalDays = daysInMonth(asOf.year, asOf.month);
  const projectedEom = fixedMonthly + (mtdMetered / asOf.day) * totalDays;

  return {
    mtdMetered,
    fixedMonthly,
    mtdTotal,
    yesterdayTotal,
    projectedEom,
    daysInMonth: totalDays,
  };
}

function formatProviderSection(r) {
  if (r.skipped) {
    const noteStr = r.notes.length > 0 ? ` — ${r.notes.join("; ")}` : "";
    return `*${r.name}*\n_Skipped_${noteStr}`;
  }
  if (r.error) {
    return `*${r.name}*\n:warning: Error: \`${r.error}\``;
  }

  const parts = [`MTD: *${fmtMoney(r.mtdCost, r.currency)}*`];
  if (r.yesterdayCost !== null && r.yesterdayCost !== undefined) {
    parts.push(`Yesterday: +${fmtMoney(r.yesterdayCost, r.currency)}`);
  }
  if (r.fixedMonthlyCost > 0) {
    parts.push(`Fixed plan: ${fmtMoney(r.fixedMonthlyCost, r.currency)}/mo`);
  }

  const lines = [`*${r.name}*`, parts.join("  |  ")];
  const topItems = Object.entries(r.breakdown)
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);
  if (topItems.length > 0) {
    const detail = topItems.map(([k, v]) => `${k}: ${fmtMoney(v, r.currency)}`).join(", ");
    lines.push(`Top: ${detail}`);
  }
  if (r.notes.length > 0) {
    lines.push(`_${r.notes.join("; ")}_`);
  }
  return lines.join("\n");
}

export function buildSlackPayload(results, asOf, monthlyBudget = null) {
  const summary = computeSummary(results, asOf);
  const yText = summary.yesterdayTotal !== null ? `+${fmtMoney(summary.yesterdayTotal)}` : "n/a";
  const fallbackText =
    `Daily Billing Tally (${asOf.iso}): ` +
    `${fmtMoney(summary.mtdTotal)} MTD | ${yText} yesterday | ` +
    `~${fmtMoney(summary.projectedEom)} EOM`;

  const summaryFields = [
    { type: "mrkdwn", text: `*MTD Total*\n${fmtMoney(summary.mtdTotal)}` },
    { type: "mrkdwn", text: `*Yesterday (24h)*\n${yText}` },
    { type: "mrkdwn", text: `*Projected EOM*\n~${fmtMoney(summary.projectedEom)}` },
  ];

  if (monthlyBudget !== null && monthlyBudget > 0) {
    const pct = (summary.mtdTotal / monthlyBudget) * 100;
    let badge = "";
    if (pct >= 100) badge = " :rotating_light:";
    else if (pct >= 80) badge = " :warning:";
    summaryFields.push({
      type: "mrkdwn",
      text: `*Monthly Budget*\n${pct.toFixed(0)}% of ${fmtMoney(monthlyBudget)}${badge}`,
    });
  } else {
    summaryFields.push({
      type: "mrkdwn",
      text: `*Fixed Plans*\n${fmtMoney(summary.fixedMonthly)}`,
    });
  }

  const blocks = [
    {
      type: "header",
      text: {
        type: "plain_text",
        text: `Daily Billing Tally — ${asOf.iso}`,
        emoji: true,
      },
    },
    { type: "section", fields: summaryFields },
    { type: "divider" },
  ];

  for (const result of results) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: formatProviderSection(result) },
    });
  }

  const now = new Date();
  const timestamp = `${now.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  blocks.push({
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        text:
          `Generated ${timestamp} • Usage figures reflect daily provider billing lag ` +
          "(typically 24h) and exclude taxes.",
      },
    ],
  });

  return { text: fallbackText, blocks };
}

export async function postToSlack(webhookUrl, payload, timeoutMs = 30000) {
  let resp;
  try {
    resp = await fetch(webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "daily-billing-tally",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(`Slack webhook network error: ${err?.message || String(err)}`);
  }
  if (!resp.ok) {
    const snippet = (await resp.text()).slice(0, 300).trim();
    throw new Error(`Slack webhook HTTP ${resp.status}: ${snippet}`);
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseBudget(raw) {
  if (raw === undefined || raw === null || !String(raw).trim()) return null;
  const val = Number(String(raw).trim());
  if (!Number.isFinite(val)) {
    throw new Error(`Invalid MONTHLY_BUDGET_USD value: ${JSON.stringify(raw)}`);
  }
  return val > 0 ? val : null;
}

function formatConsoleSummary(results, payload) {
  const lines = [payload.text, "-".repeat(60)];
  for (const r of results) {
    if (r.skipped) {
      const note = r.notes.length > 0 ? ` (${r.notes.join("; ")})` : "";
      lines.push(`- ${r.name}: SKIPPED${note}`);
    } else if (r.error) {
      lines.push(`- ${r.name}: ERROR - ${r.error}`);
    } else {
      const yStr = r.yesterdayCost !== null ? `+${fmtMoney(r.yesterdayCost, r.currency)}` : "n/a";
      const fixedStr =
        r.fixedMonthlyCost > 0 ? `, fixed ${fmtMoney(r.fixedMonthlyCost, r.currency)}/mo` : "";
      lines.push(`- ${r.name}: MTD ${fmtMoney(r.mtdCost, r.currency)} | yesterday ${yStr}${fixedStr}`);
    }
  }
  return lines.join("\n");
}

const HELP_TEXT = `Usage: node daily-tally.js [options]

Options:
  --dry-run          Print tally without posting to Slack
  --date YYYY-MM-DD  Target date in UTC (defaults to today UTC)
  --env-file PATH    Path to .env file (defaults to .env next to this script)
  --json             Print full Slack Block Kit JSON payload (with --dry-run)
  -h, --help         Show this help message
`;

export async function main(argv = process.argv.slice(2), deps = {}) {
  const stdout = deps.stdout ?? ((msg) => process.stdout.write(`${msg}\n`));
  const stderr = deps.stderr ?? ((msg) => process.stderr.write(`${msg}\n`));
  const env = deps.env ?? process.env;
  const doLoadEnv = deps.loadEnvFile ?? ((p) => loadEnvFile(p, env));
  const doFetchCloudflare = deps.fetchCloudflare ?? ((d) => fetchCloudflare(d, env));
  const doFetchGitHubPersonal = deps.fetchGitHubPersonal ?? ((d) => fetchGitHubPersonal(d, env));
  const doFetchGitHubOrg = deps.fetchGitHubOrg ?? ((d) => fetchGitHubOrg(d, env));
  const doFetchBlacksmith = deps.fetchBlacksmith ?? ((d) => fetchBlacksmith(d, env));
  const doPostToSlack = deps.postToSlack ?? postToSlack;

  let parsedArgs;
  try {
    parsedArgs = parseArgs({
      args: argv,
      options: {
        "dry-run": { type: "boolean", default: false },
        date: { type: "string" },
        "env-file": { type: "string" },
        json: { type: "boolean", default: false },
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

  doLoadEnv(values["env-file"] || join(SCRIPT_DIR, ".env"));

  let asOf;
  try {
    asOf = values.date ? parseIsoDate(values.date) : todayUtcDate();
  } catch (err) {
    stderr(`Error: ${err?.message || String(err)}`);
    return 1;
  }

  let monthlyBudget;
  try {
    monthlyBudget = parseBudget(env.MONTHLY_BUDGET_USD);
  } catch (err) {
    stderr(`Error: ${err?.message || String(err)}`);
    return 1;
  }

  const results = [
    await doFetchCloudflare(asOf),
    await doFetchGitHubPersonal(asOf),
    await doFetchGitHubOrg(asOf),
    await doFetchBlacksmith(asOf),
  ];

  const payload = buildSlackPayload(results, asOf, monthlyBudget);

  if (values["dry-run"]) {
    if (values.json) {
      stdout(JSON.stringify(payload, null, 2));
    } else {
      stdout(formatConsoleSummary(results, payload));
    }
    return 0;
  }

  const webhookUrl = (env.SLACK_WEBHOOK_URL || "").trim();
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

  stdout(formatConsoleSummary(results, payload));
  stdout("Posted daily billing tally to Slack.");
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await main();
  process.exit(code);
}
