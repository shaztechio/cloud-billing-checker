/**
 * Bounded-concurrency account check runner with per-account error isolation
 * and secret redaction.
 */

import { getProvider } from "./providers/index.js";
import { makeResult } from "./providers/result.js";

export function redactSecrets(text, secretValues = []) {
  if (typeof text !== "string" || !text || secretValues.length === 0) {
    return text;
  }
  let sanitized = text;
  // Redact longer secrets first to avoid partial substring collisions
  const sorted = [...secretValues].sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    if (secret && secret.length >= 6 && sanitized.includes(secret)) {
      sanitized = sanitized.split(secret).join("[REDACTED]");
    }
  }
  return sanitized;
}

/**
 * Execute billing checks across configured accounts with bounded concurrency,
 * preserving deterministic config order.
 */
export async function runAccountChecks(accounts, ctx, { concurrency = 4, secretValues = [] } = {}) {
  const results = new Array(accounts.length);
  const activeIndices = [];

  for (let i = 0; i < accounts.length; i++) {
    const account = accounts[i];
    if (!account.enabled) {
      results[i] = makeResult({
        id: account.id,
        provider: account.provider,
        category: account.category,
        name: account.name,
        group: account.group,
        budgetUsd: account.budgetUsd,
        skipped: true,
        notes: ["Disabled in config"],
      });
    } else {
      activeIndices.push(i);
    }
  }

  if (activeIndices.length === 0) return results;

  const limit = Math.max(1, Math.min(Number(concurrency) || 1, activeIndices.length));
  let cursor = 0;

  async function worker() {
    while (cursor < activeIndices.length) {
      const idx = activeIndices[cursor++];
      const account = accounts[idx];
      const provider = getProvider(account.provider);
      if (!provider) {
        results[idx] = makeResult({
          id: account.id,
          provider: account.provider,
          category: account.category || account.provider,
          name: account.name || account.id,
          group: account.group,
          error: `Unknown provider "${account.provider}"`,
        });
        continue;
      }

      try {
        const res = await provider.fetch(account, ctx);
        if (res.error) {
          res.error = redactSecrets(res.error, secretValues);
        }
        results[idx] = res;
      } catch (err) {
        results[idx] = makeResult({
          id: account.id,
          provider: account.provider,
          category: account.category,
          name: account.name,
          group: account.group,
          budgetUsd: account.budgetUsd,
          error: redactSecrets(err?.message || String(err), secretValues),
        });
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}
