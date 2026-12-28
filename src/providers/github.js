/**
 * GitHub billing checkers (Personal & Organization usage API).
 */

import { yesterdayOf } from "../utils/date.js";
import { toNumber } from "../utils/env.js";
import { httpGetJson } from "../utils/http.js";
import { makeResult } from "./result.js";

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

export function githubUsageUrl(scope, account, year, month, day = null) {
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

function createGitHubProvider({ type, scope, category, labelPrefix, envComment, tokenDesc, accountDesc }) {
  return {
    type,
    category,
    envComment,

    defaultName(cfg) {
      if (cfg.name) return cfg.name;
      if (cfg.account) return `${labelPrefix} (${cfg.account})`;
      if (cfg.id) return `${labelPrefix} (${cfg.id})`;
      return labelPrefix;
    },

    getReferencedEnvVars(cfg) {
      const refs = [];
      if (cfg.accountEnv) {
        refs.push({
          envName: cfg.accountEnv,
          field: "accountEnv",
          required: true,
          description: accountDesc,
        });
      }
      if (cfg.tokenEnv) {
        refs.push({
          envName: cfg.tokenEnv,
          field: "tokenEnv",
          required: true,
          description: tokenDesc,
        });
      }
      return refs;
    },

    async fetch(cfg, ctx) {
      const getJson = ctx.httpGetJson ?? httpGetJson;
      const account = cfg.account ? String(cfg.account).trim() : ctx.secrets.get(cfg.accountEnv);
      const token = ctx.secrets.get(cfg.tokenEnv);

      const resolvedName = cfg.hasExplicitName
        ? cfg.name
        : account
          ? `${labelPrefix} (${account})`
          : cfg.name;

      const base = {
        id: cfg.id,
        provider: type,
        category,
        name: resolvedName,
        group: cfg.group ?? null,
        budgetUsd: cfg.budgetUsd ?? null,
      };

      const missing = [];
      if (!account) missing.push(cfg.accountEnv || "account");
      if (!token) missing.push(cfg.tokenEnv);
      if (missing.length > 0) {
        return makeResult({
          ...base,
          error: `Missing required credential(s): ${missing.join(", ")}`,
        });
      }

      const headers = {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "daily-billing-tally",
      };
      const yesterday = yesterdayOf(ctx.asOf);

      try {
        const mtdUrl = githubUsageUrl(scope, account, ctx.asOf.year, ctx.asOf.month);
        const payload = await getJson(mtdUrl, headers);
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          throw new Error("Unexpected GitHub billing response format");
        }
        const parsed = parseGitHubUsage(payload, yesterday);
        let yesterdayCost = parsed.yesterdayCost;

        // On day 1 of the month, yesterday belongs to the previous month.
        if (ctx.asOf.day === 1) {
          const yUrl = githubUsageUrl(scope, account, yesterday.year, yesterday.month, yesterday.day);
          const yPayload = await getJson(yUrl, headers);
          if (yPayload && typeof yPayload === "object" && !Array.isArray(yPayload)) {
            yesterdayCost = parseGitHubUsage(yPayload, yesterday).mtdCost;
          }
        }

        return makeResult({
          ...base,
          mtdCost: parsed.mtdCost,
          yesterdayCost,
          breakdown: parsed.breakdown,
          currency: "USD",
        });
      } catch (err) {
        return makeResult({ ...base, error: err?.message || String(err) });
      }
    },
  };
}

export const githubPersonalProvider = createGitHubProvider({
  type: "githubPersonal",
  scope: "user",
  category: "GitHub Personal",
  labelPrefix: "GitHub Personal",
  envComment: "Fine-grained PAT: Account -> Plan: Read-only",
  tokenDesc: "GitHub Personal Fine-grained PAT (Account -> Plan: Read-only)",
  accountDesc: "GitHub username",
});

export const githubOrgProvider = createGitHubProvider({
  type: "githubOrg",
  scope: "org",
  category: "GitHub Organizations",
  labelPrefix: "GitHub Org",
  envComment: "Fine-grained PAT: Resource owner = org, Organization -> Administration: Read-only",
  tokenDesc: "GitHub Org Fine-grained PAT (Resource owner = org, Organization -> Administration: Read-only)",
  accountDesc: "GitHub organization slug",
});
