/**
 * Slack Block Kit formatter (supports flat, grouped-by-provider, and grouped-by-group
 * views with automatic compact packing and strict 50-block / 3,000-char limits).
 */

import {
  computeBudgetStatus,
  computeSummary,
  fmtMoney,
  formatMultiCurrencyTotal,
} from "../summary.js";

const MAX_SLACK_BLOCKS = 50;
const MAX_SECTION_CHARS = 2850;
const COMPACT_THRESHOLD = 8;

function formatBudgetInline(r) {
  if (!r.budgetUsd || (r.currency || "USD").toUpperCase() !== "USD") return "";
  const status = computeBudgetStatus(r.mtdCost + r.fixedMonthlyCost, r.budgetUsd);
  if (!status || !status.badge) return "";
  return `  ${status.badge} ${status.pct.toFixed(0)}% of ${fmtMoney(status.budgetUsd)}`;
}

function formatTopBreakdown(r) {
  const topItems = Object.entries(r.breakdown || {})
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);
  if (topItems.length === 0) return "";
  return topItems.map(([k, v]) => `${k}: ${fmtMoney(v, r.currency)}`).join(", ");
}

export function formatDetailedSection(r) {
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

  const budgetNote = formatBudgetInline(r);
  const lines = [`*${r.name}*${budgetNote}`, parts.join("  |  ")];
  const top = formatTopBreakdown(r);
  if (top) lines.push(`Top: ${top}`);
  if (r.notes.length > 0) lines.push(`_${r.notes.join("; ")}_`);
  return lines.join("\n");
}

export function formatCompactLine(r) {
  if (r.skipped) {
    const noteStr = r.notes.length > 0 ? ` (${r.notes.join("; ")})` : "";
    return `• *${r.name}* — _Skipped_${noteStr}`;
  }
  if (r.error) {
    return `• *${r.name}* — :warning: \`${r.error}\``;
  }

  const parts = [`MTD *${fmtMoney(r.mtdCost, r.currency)}*`];
  if (r.yesterdayCost !== null && r.yesterdayCost !== undefined) {
    parts.push(`+${fmtMoney(r.yesterdayCost, r.currency)} yest`);
  }
  if (r.fixedMonthlyCost > 0) {
    parts.push(`fixed ${fmtMoney(r.fixedMonthlyCost, r.currency)}/mo`);
  }

  const budgetNote = formatBudgetInline(r);
  const top = formatTopBreakdown(r);
  const notes = r.notes.length > 0 ? ` _(${r.notes.join("; ")})_` : "";
  const base = `• *${r.name}* — ${parts.join(" | ")}${budgetNote}${notes}`;
  return top ? `${base}\n    _Top: ${top}_` : base;
}

function packLinesIntoSections(headerLine, lines) {
  const sections = [];
  let current = headerLine ? [headerLine] : [];
  let currentLen = headerLine ? headerLine.length : 0;

  for (const rawLine of lines) {
    const line = rawLine.length > MAX_SECTION_CHARS ? `${rawLine.slice(0, MAX_SECTION_CHARS - 3)}...` : rawLine;
    const addedLen = (current.length > 0 ? 1 : 0) + line.length;
    if (current.length > 0 && currentLen + addedLen > MAX_SECTION_CHARS) {
      sections.push({
        type: "section",
        text: { type: "mrkdwn", text: current.join("\n") },
      });
      current = [line];
      currentLen = line.length;
    } else {
      current.push(line);
      currentLen += addedLen;
    }
  }

  if (current.length > 0) {
    sections.push({
      type: "section",
      text: { type: "mrkdwn", text: current.join("\n") },
    });
  }
  return sections;
}

function groupResults(results, groupBy) {
  const groups = new Map();
  for (const r of results) {
    const key =
      groupBy === "group"
        ? r.group || "Ungrouped"
        : r.category || r.provider || "Other";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  return groups;
}

export function buildSlackPayload(
  results,
  asOf,
  { monthlyBudget = null, groupBy = "provider", showSkipped = false } = {}
) {
  const summary = computeSummary(results, asOf);
  const mtdText = formatMultiCurrencyTotal(summary, "mtdTotal");
  const yText = formatMultiCurrencyTotal(summary, "yesterdayTotal", { prefix: "+" });
  const eomText = formatMultiCurrencyTotal(summary, "projectedEom", { prefix: "~" });
  const fixedText = formatMultiCurrencyTotal(summary, "fixedMonthly");

  const fallbackText =
    `Daily Billing Tally (${asOf.iso}): ` +
    `${mtdText} MTD | ${yText} yesterday | ${eomText} EOM`;

  const summaryFields = [
    { type: "mrkdwn", text: `*MTD Total*\n${mtdText}` },
    { type: "mrkdwn", text: `*Yesterday (24h)*\n${yText}` },
    { type: "mrkdwn", text: `*Projected EOM*\n${eomText}` },
  ];

  if (monthlyBudget !== null && monthlyBudget > 0) {
    const usdSpent = summary.byCurrency.USD ? summary.byCurrency.USD.mtdTotal : 0;
    const status = computeBudgetStatus(usdSpent, monthlyBudget);
    const badge = status?.badge ? ` ${status.badge}` : "";
    const scopeNote = summary.mixedCurrencies ? " (USD)" : "";
    summaryFields.push({
      type: "mrkdwn",
      text: `*Monthly Budget${scopeNote}*\n${status.pct.toFixed(0)}% of ${fmtMoney(monthlyBudget)}${badge}`,
    });
  } else {
    summaryFields.push({
      type: "mrkdwn",
      text: `*Fixed Plans*\n${fixedText}`,
    });
  }

  const headerBlocks = [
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

  const hiddenSkippedCount = showSkipped ? 0 : results.filter((r) => r.skipped).length;
  const visible = showSkipped ? results : results.filter((r) => !r.skipped);

  const bodyBlocks = [];
  if (visible.length === 0) {
    bodyBlocks.push({
      type: "section",
      text: { type: "mrkdwn", text: "_No enabled accounts to report._" },
    });
  } else if (groupBy === "none") {
    if (visible.length <= COMPACT_THRESHOLD) {
      for (const r of visible) {
        bodyBlocks.push({
          type: "section",
          text: { type: "mrkdwn", text: formatDetailedSection(r) },
        });
      }
    } else {
      bodyBlocks.push(...packLinesIntoSections(null, visible.map(formatCompactLine)));
    }
  } else {
    const grouped = groupResults(visible, groupBy);
    for (const [groupLabel, items] of grouped.entries()) {
      const groupSummary = computeSummary(items, asOf);
      const groupMtd = formatMultiCurrencyTotal(groupSummary, "mtdTotal");
      const groupYest = formatMultiCurrencyTotal(groupSummary, "yesterdayTotal", { prefix: "+" });
      const subtotalStr =
        groupSummary.activeCount > 0
          ? ` — MTD: *${groupMtd}*${groupYest !== "n/a" ? ` (${groupYest} yest)` : ""}`
          : "";
      const headerLine = `*${groupLabel}*${subtotalStr}`;
      const lines = items.map(formatCompactLine);
      bodyBlocks.push(...packLinesIntoSections(headerLine, lines));
    }
  }

  const now = new Date();
  const timestamp = `${now.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const footerParts = [`Generated ${timestamp}`];
  if (hiddenSkippedCount > 0) {
    footerParts.push(
      `${hiddenSkippedCount} disabled account${hiddenSkippedCount === 1 ? "" : "s"} hidden`
    );
  }
  footerParts.push("Usage figures reflect daily provider billing lag (typically 24h) and exclude taxes.");

  const footerBlock = {
    type: "context",
    elements: [{ type: "mrkdwn", text: footerParts.join(" • ") }],
  };

  // Enforce Slack's hard 50-block limit
  const maxBodyBlocks = MAX_SLACK_BLOCKS - headerBlocks.length - 1;
  let finalBody = bodyBlocks;
  if (bodyBlocks.length > maxBodyBlocks) {
    const kept = bodyBlocks.slice(0, maxBodyBlocks - 1);
    const omitted = bodyBlocks.length - kept.length;
    kept.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `_…${omitted} additional section(s) omitted to stay within Slack's ${MAX_SLACK_BLOCKS}-block limit._`,
      },
    });
    finalBody = kept;
  }

  return {
    text: fallbackText,
    blocks: [...headerBlocks, ...finalBody, footerBlock],
  };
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
