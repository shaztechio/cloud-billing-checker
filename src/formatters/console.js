/**
 * Human-readable CLI console output formatter.
 */

import { fmtMoney } from "../summary.js";

export function formatConsoleSummary(results, payload, { showSkipped = true } = {}) {
  const lines = [payload.text, "-".repeat(60)];
  for (const r of results) {
    if (r.skipped) {
      if (!showSkipped) continue;
      const note = r.notes.length > 0 ? ` (${r.notes.join("; ")})` : "";
      lines.push(`- ${r.name} [${r.id}]: SKIPPED${note}`);
    } else if (r.error) {
      lines.push(`- ${r.name} [${r.id}]: ERROR - ${r.error}`);
    } else {
      const yStr = r.yesterdayCost !== null ? `+${fmtMoney(r.yesterdayCost, r.currency)}` : "n/a";
      const fixedStr =
        r.fixedMonthlyCost > 0 ? `, fixed ${fmtMoney(r.fixedMonthlyCost, r.currency)}/mo` : "";
      const groupStr = r.group ? ` (${r.group})` : "";
      lines.push(
        `- ${r.name} [${r.id}]${groupStr}: MTD ${fmtMoney(r.mtdCost, r.currency)} | yesterday ${yStr}${fixedStr}`
      );
    }
  }
  return lines.join("\n");
}
