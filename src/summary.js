/**
 * Currency-aware billing summary, EOM projection, and budget calculations.
 */

import { daysInMonth } from "./utils/date.js";

export function fmtMoney(amount, currency = "USD") {
  const formatted = Number(amount).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return currency === "USD" ? `$${formatted}` : `${currency} ${formatted}`;
}

function summarizeBucket(active, asOf, totalDays) {
  const mtdMetered = active.reduce((sum, r) => sum + r.mtdCost, 0);
  const fixedMonthly = active.reduce((sum, r) => sum + r.fixedMonthlyCost, 0);
  const mtdTotal = mtdMetered + fixedMonthly;

  const yValues = active
    .map((r) => r.yesterdayCost)
    .filter((v) => v !== null && v !== undefined);
  const yesterdayTotal = yValues.length > 0 ? yValues.reduce((sum, v) => sum + v, 0) : null;
  const projectedEom = fixedMonthly + (mtdMetered / asOf.day) * totalDays;

  return {
    mtdMetered,
    fixedMonthly,
    mtdTotal,
    yesterdayTotal,
    projectedEom,
  };
}

export function computeSummary(results, asOf) {
  const active = results.filter((r) => !r.error && !r.skipped);
  const totalDays = daysInMonth(asOf.year, asOf.month);

  const buckets = new Map();
  for (const r of active) {
    const currency = (r.currency || "USD").toUpperCase();
    if (!buckets.has(currency)) buckets.set(currency, []);
    buckets.get(currency).push(r);
  }

  const byCurrency = {};
  for (const [currency, list] of buckets.entries()) {
    byCurrency[currency] = summarizeBucket(list, asOf, totalDays);
  }

  const currencies = Object.keys(byCurrency);
  const mixedCurrencies = currencies.length > 1;
  const primaryCurrency = byCurrency.USD ? "USD" : currencies[0] || "USD";
  const primary = byCurrency[primaryCurrency] || summarizeBucket([], asOf, totalDays);

  return {
    ...primary,
    primaryCurrency,
    currencies,
    mixedCurrencies,
    byCurrency,
    daysInMonth: totalDays,
    activeCount: active.length,
    errorCount: results.filter((r) => Boolean(r.error)).length,
    skippedCount: results.filter((r) => r.skipped).length,
  };
}

export function formatMultiCurrencyTotal(summary, field, { prefix = "" } = {}) {
  if (summary.currencies.length === 0) {
    if (field === "yesterdayTotal") return "n/a";
    return `${prefix}${fmtMoney(0, "USD")}`;
  }

  const parts = [];
  for (const currency of summary.currencies) {
    const val = summary.byCurrency[currency][field];
    if (val === null || val === undefined) continue;
    parts.push(`${prefix}${fmtMoney(val, currency)}`);
  }

  if (parts.length === 0) return "n/a";
  return parts.join(" + ");
}

export function computeBudgetStatus(spent, budgetUsd) {
  if (budgetUsd === null || budgetUsd === undefined || budgetUsd <= 0) return null;
  const pct = (spent / budgetUsd) * 100;
  let badge = "";
  if (pct >= 100) badge = ":rotating_light:";
  else if (pct >= 80) badge = ":warning:";
  return { pct, badge, budgetUsd };
}
