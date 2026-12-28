/**
 * Cloudflare billing checker (Billable Usage API + optional fixed Subscriptions API).
 */

import { monthStartOf, yesterdayOf } from "../utils/date.js";
import { toNumber } from "../utils/env.js";
import { httpGetJson } from "../utils/http.js";
import { makeResult } from "./result.js";

const INACTIVE_SUBSCRIPTION_STATES = new Set(["canceled", "cancelled", "expired"]);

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

export const cloudflareProvider = {
  type: "cloudflare",
  category: "Cloudflare",
  envComment: "Account -> Billing: Read (https://dash.cloudflare.com/profile/api-tokens)",

  defaultName(cfg) {
    if (cfg.name) return cfg.name;
    if (cfg.id) return `Cloudflare (${cfg.id})`;
    return "Cloudflare";
  },

  getReferencedEnvVars(cfg) {
    const refs = [];
    if (cfg.accountIdEnv) {
      refs.push({
        envName: cfg.accountIdEnv,
        field: "accountIdEnv",
        required: true,
        description: "Cloudflare 32-char Account ID",
      });
    }
    if (cfg.tokenEnv) {
      refs.push({
        envName: cfg.tokenEnv,
        field: "tokenEnv",
        required: true,
        description: "Cloudflare API Token (Account -> Billing: Read)",
      });
    }
    return refs;
  },

  async fetch(cfg, ctx) {
    const getJson = ctx.httpGetJson ?? httpGetJson;
    const base = {
      id: cfg.id,
      provider: this.type,
      category: this.category,
      name: cfg.name,
      group: cfg.group ?? null,
      budgetUsd: cfg.budgetUsd ?? null,
    };

    const token = ctx.secrets.get(cfg.tokenEnv);
    const accountId = cfg.accountId ? String(cfg.accountId).trim() : ctx.secrets.get(cfg.accountIdEnv);
    const missing = [];
    if (!token) missing.push(cfg.tokenEnv);
    if (!accountId) missing.push(cfg.accountIdEnv || "accountId");
    if (missing.length > 0) {
      return makeResult({
        ...base,
        error: `Missing required credential(s): ${missing.join(", ")}`,
      });
    }

    const monthStart = monthStartOf(ctx.asOf);
    const yesterday = yesterdayOf(ctx.asOf);
    const queryStart = monthStart.iso <= yesterday.iso ? monthStart.iso : yesterday.iso;
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "User-Agent": "daily-billing-tally",
    };
    const baseUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}`;
    const usageUrl = `${baseUrl}/billable-usage?from=${queryStart}&to=${ctx.asOf.iso}`;

    let parsed;
    try {
      const payload = await getJson(usageUrl, headers);
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new Error("Unexpected billable-usage response format");
      }
      parsed = parseCloudflareBillableUsage(payload, monthStart, yesterday);
    } catch (err) {
      return makeResult({ ...base, error: err?.message || String(err) });
    }

    const result = makeResult({
      ...base,
      mtdCost: parsed.mtdCost,
      yesterdayCost: parsed.yesterdayCost,
      breakdown: parsed.breakdown,
      currency: parsed.currency,
    });

    if (cfg.includeSubscriptions !== false) {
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
  },
};
