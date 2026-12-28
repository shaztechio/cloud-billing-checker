/**
 * Provider registry — single place to register and look up billing providers.
 */

import { blacksmithProvider } from "./blacksmith.js";
import { cloudflareProvider } from "./cloudflare.js";
import { githubOrgProvider, githubPersonalProvider } from "./github.js";

const PROVIDERS = new Map([
  [cloudflareProvider.type, cloudflareProvider],
  [githubPersonalProvider.type, githubPersonalProvider],
  [githubOrgProvider.type, githubOrgProvider],
  [blacksmithProvider.type, blacksmithProvider],
]);

export const PROVIDER_ORDER = ["cloudflare", "githubPersonal", "githubOrg", "blacksmith"];

export function getProvider(type) {
  return PROVIDERS.get(type) ?? null;
}

export function listProviders() {
  return [...PROVIDERS.values()];
}

/**
 * Normalize CLI provider filter values (e.g. "github-org", "github_org", "githubOrg").
 */
export function normalizeProviderType(input) {
  const canonical = String(input || "")
    .trim()
    .toLowerCase()
    .replace(/[-_\s]/g, "");
  for (const type of PROVIDERS.keys()) {
    if (type.toLowerCase() === canonical) return type;
  }
  return null;
}
