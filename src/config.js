/**
 * YAML configuration discovery, schema + semantic validation, account normalization,
 * environment-variable reference extraction, and SecretStore resolution.
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { getProvider, PROVIDER_ORDER } from "./providers/index.js";
import { loadDefaultSchema, validateAgainstSchema } from "./schema-validator.js";
import { parseYaml } from "./utils/yaml.js";

export class ConfigError extends Error {
  constructor(message, details = []) {
    super(message);
    this.name = "ConfigError";
    this.details = details;
  }
}

/**
 * SecretStore resolves secret/env names from process.env first, falling back to
 * BILLING_SECRETS_JSON (used in GitHub Actions so adding accounts needs no workflow edits).
 */
export function createSecretStore(env = process.env) {
  let bundled = {};
  const rawBundle = env.BILLING_SECRETS_JSON;
  if (rawBundle !== undefined && String(rawBundle).trim() !== "") {
    let parsed;
    try {
      parsed = JSON.parse(String(rawBundle));
    } catch (err) {
      throw new ConfigError(`Invalid BILLING_SECRETS_JSON: ${err?.message || String(err)}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ConfigError("BILLING_SECRETS_JSON must be a JSON object mapping key names to values.");
    }
    bundled = parsed;
  }

  return {
    get(key) {
      if (!key) return "";
      const direct = env[key];
      if (direct !== undefined && direct !== null && String(direct).trim() !== "") {
        return String(direct).trim();
      }
      const fromBundle = bundled[key];
      if (fromBundle !== undefined && fromBundle !== null && String(fromBundle).trim() !== "") {
        return String(fromBundle).trim();
      }
      return "";
    },

    has(key) {
      return this.get(key) !== "";
    },

    sourceOf(key) {
      if (!key) return "missing";
      const direct = env[key];
      if (direct !== undefined && direct !== null && String(direct).trim() !== "") {
        return "env";
      }
      const fromBundle = bundled[key];
      if (fromBundle !== undefined && fromBundle !== null && String(fromBundle).trim() !== "") {
        return "BILLING_SECRETS_JSON";
      }
      return "missing";
    },

    /**
     * Collect all non-empty secret values for redaction in error output.
     */
    allSecretValues(keys = []) {
      const vals = new Set();
      for (const k of keys) {
        const v = this.get(k);
        if (v && v.length >= 6) vals.add(v);
      }
      for (const v of Object.values(bundled)) {
        const s = v !== undefined && v !== null ? String(v).trim() : "";
        if (s && s.length >= 6) vals.add(s);
      }
      return [...vals];
    },
  };
}

function slugify(str) {
  const s = String(str || "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return s || "account";
}

function allocateId(providerType, rawAccount, index, usedIds, errors, path) {
  if (rawAccount.id) {
    if (usedIds.has(rawAccount.id)) {
      errors.push(`${path}.id: duplicate account id "${rawAccount.id}"`);
      return rawAccount.id;
    }
    usedIds.add(rawAccount.id);
    return rawAccount.id;
  }

  const hint = rawAccount.account || rawAccount.org || rawAccount.name || `${index + 1}`;
  const base = `${slugify(providerType)}-${slugify(hint)}`;
  let candidate = base;
  let counter = 2;
  while (usedIds.has(candidate)) {
    candidate = `${base}-${counter++}`;
  }
  usedIds.add(candidate);
  return candidate;
}

/**
 * Resolve YAML config text from --config, BILLING_CONFIG_YAML, or ./accounts.yaml|yml.
 */
export function resolveConfigSource({ configPath = null, env = process.env, baseDir = process.cwd() } = {}) {
  if (configPath) {
    const resolved = resolve(configPath);
    if (!existsSync(resolved)) {
      throw new ConfigError(`Configuration file not found: ${configPath}`);
    }
    return { source: resolved, text: readFileSync(resolved, "utf8") };
  }

  if (env.BILLING_CONFIG_YAML && String(env.BILLING_CONFIG_YAML).trim() !== "") {
    return { source: "BILLING_CONFIG_YAML", text: String(env.BILLING_CONFIG_YAML) };
  }

  for (const filename of ["accounts.yaml", "accounts.yml"]) {
    const candidate = join(baseDir, filename);
    if (existsSync(candidate)) {
      return { source: candidate, text: readFileSync(candidate, "utf8") };
    }
  }

  throw new ConfigError(
    "No billing configuration found. Copy accounts.example.yaml to accounts.yaml, pass --config <path>, or set BILLING_CONFIG_YAML."
  );
}

/**
 * Parse and validate YAML configuration text against accounts.schema.json + semantic rules.
 */
export function parseAndValidateConfig(yamlText, { schema = loadDefaultSchema(), source = "accounts.yaml" } = {}) {
  let raw;
  try {
    raw = parseYaml(yamlText);
  } catch (err) {
    throw new ConfigError(`Failed to parse ${source}: ${err?.message || String(err)}`);
  }

  const validation = validateAgainstSchema(raw, schema);
  if (!validation.valid) {
    const details = validation.errors.map((e) => `${e.path}: ${e.message}`);
    throw new ConfigError(
      `Invalid configuration in ${source}:\n  - ${details.join("\n  - ")}`,
      details
    );
  }

  const defaults = {
    concurrency: raw.defaults?.concurrency ?? 4,
    monthlyBudgetUsd: raw.defaults?.monthlyBudgetUsd ?? null,
    groupBy: raw.defaults?.groupBy ?? "provider",
    showSkipped: raw.defaults?.showSkipped ?? false,
  };

  const accounts = [];
  const usedIds = new Set();
  const semanticErrors = [];
  const providersObj = raw.providers || {};

  for (const providerType of PROVIDER_ORDER) {
    const entry = providersObj[providerType];
    if (entry === undefined || entry === null) continue;

    const provider = getProvider(providerType);
    const list = providerType === "blacksmith" ? [entry] : entry;

    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const path = providerType === "blacksmith" ? "providers.blacksmith" : `providers.${providerType}[${i}]`;
      const id = allocateId(providerType, item, i, usedIds, semanticErrors, path);
      const hasExplicitName = Boolean(item.name);
      const normalized = {
        ...item,
        id,
        provider: providerType,
        category: provider.category,
        enabled: item.enabled !== false,
        hasExplicitName,
        name: provider.defaultName({ ...item, id }),
        group: item.group ?? null,
        budgetUsd: item.budgetUsd ?? null,
      };
      if (providerType === "cloudflare") {
        normalized.includeSubscriptions = item.includeSubscriptions !== false;
      }
      accounts.push(normalized);
    }
  }

  if (semanticErrors.length > 0) {
    throw new ConfigError(
      `Invalid configuration in ${source}:\n  - ${semanticErrors.join("\n  - ")}`,
      semanticErrors
    );
  }

  return {
    version: raw.version,
    source,
    defaults,
    accounts,
  };
}

/**
 * Extract all referenced *Env variables across configured accounts (deduplicated in order).
 */
export function extractEnvRefs(config, { includeDisabled = true } = {}) {
  const byName = new Map();

  for (const account of config.accounts) {
    if (!includeDisabled && !account.enabled) continue;
    const provider = getProvider(account.provider);
    if (!provider) continue;

    for (const ref of provider.getReferencedEnvVars(account)) {
      if (!byName.has(ref.envName)) {
        byName.set(ref.envName, {
          envName: ref.envName,
          provider: account.provider,
          category: provider.category,
          envComment: provider.envComment,
          description: ref.description,
          required: ref.required,
          usedBy: [],
          anyEnabled: false,
        });
      }
      const entry = byName.get(ref.envName);
      entry.usedBy.push({
        id: account.id,
        name: account.name,
        provider: account.provider,
        enabled: account.enabled,
        field: ref.field,
      });
      if (account.enabled) {
        entry.anyEnabled = true;
      }
      if (ref.required) {
        entry.required = true;
      }
    }
  }

  return [...byName.values()];
}
