/**
 * Blacksmith.sh single-account billing checker (via `blacksmith` CLI JSON output).
 */

import { spawnSync } from "node:child_process";
import { extractFirstNumber, extractFirstString } from "../utils/env.js";
import { makeResult } from "./result.js";

const COST_KEYS = ["cost", "estimated_cost", "total_cost", "cost_usd", "amount"];
const LABEL_KEYS = ["runner_type", "sku", "name", "type"];
const LIST_KEYS = ["data", "items", "usage"];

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

export const blacksmithProvider = {
  type: "blacksmith",
  category: "Blacksmith.sh",
  envComment: "API / org token from https://app.blacksmith.sh/settings",

  defaultName(cfg) {
    if (cfg.name) return cfg.name;
    if (cfg.org) return `Blacksmith.sh (${cfg.org})`;
    return "Blacksmith.sh";
  },

  getReferencedEnvVars(cfg) {
    const refs = [];
    if (cfg.orgEnv) {
      refs.push({
        envName: cfg.orgEnv,
        field: "orgEnv",
        required: false,
        description: "Blacksmith organization slug",
      });
    }
    if (cfg.tokenEnv) {
      refs.push({
        envName: cfg.tokenEnv,
        field: "tokenEnv",
        required: true,
        description: "Blacksmith API / org token (https://app.blacksmith.sh/settings)",
      });
    }
    return refs;
  },

  async fetch(cfg, ctx) {
    const runSpawn = ctx.spawnSync ?? spawnSync;
    const org = cfg.org ? String(cfg.org).trim() : cfg.orgEnv ? ctx.secrets.get(cfg.orgEnv) : "";
    const apiToken = cfg.tokenEnv ? ctx.secrets.get(cfg.tokenEnv) : "";

    const resolvedName = cfg.hasExplicitName
      ? cfg.name
      : org
        ? `Blacksmith.sh (${org})`
        : cfg.name;

    const base = {
      id: cfg.id,
      provider: this.type,
      category: this.category,
      name: resolvedName,
      group: cfg.group ?? null,
      budgetUsd: cfg.budgetUsd ?? null,
    };

    if (cfg.tokenEnv && !apiToken) {
      return makeResult({
        ...base,
        error: `Missing required credential(s): ${cfg.tokenEnv}`,
      });
    }

    const bin = (cfg.bin || "blacksmith").trim() || "blacksmith";
    const childEnv = { ...(ctx.env ?? process.env) };
    if (apiToken) childEnv.BLACKSMITH_API_TOKEN = apiToken;

    const notes = [];
    if (apiToken && org) {
      const login = runSpawn(
        bin,
        ["auth", "login", "--api-token", "-", "--non-interactive", "--organization", org],
        { encoding: "utf8", input: `${apiToken}\n`, env: childEnv, timeout: 30000 }
      );
      if (login.error?.code === "ENOENT") {
        return makeResult({
          ...base,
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
        ["usage", "--since", `${ctx.asOf.day}d`, "--breakdown-by", "runner_type", "--format", "json"],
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
          ...base,
          error: "blacksmith CLI not found on PATH (install: curl -fsSL https://get.blacksmith.sh | sh)",
        });
      }
      return makeResult({ ...base, error: err?.message || String(err) });
    }

    try {
      const storagePayload = runBlacksmithJson(
        bin,
        ["usage", "storage", "--since", `${ctx.asOf.day}d`, "--format", "json"],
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
      ...base,
      mtdCost,
      yesterdayCost,
      breakdown,
      currency: "USD",
      notes,
    });
  },
};
