/**
 * Shared .env parsing, loading, and numeric helper utilities.
 */

import { existsSync, readFileSync } from "node:fs";

/**
 * Parse KEY=VALUE pairs from dotenv content. Last occurrence of a duplicate key wins.
 */
export function parseEnvContent(content) {
  const map = new Map();
  for (const rawLine of String(content).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const cleaned = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIdx = cleaned.indexOf("=");
    if (eqIdx === -1) continue;

    const key = cleaned.slice(0, eqIdx).trim();
    let value = cleaned.slice(eqIdx + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (key) {
      map.set(key, value);
    }
  }
  return [...map.entries()];
}

/**
 * Load KEY=VALUE pairs from a .env file without overriding existing env vars.
 */
export function loadEnvFile(filePath, env = process.env) {
  if (!existsSync(filePath)) return false;
  const content = readFileSync(filePath, "utf8");
  for (const [key, value] of parseEnvContent(content)) {
    if (!(key in env)) {
      env[key] = value;
    }
  }
  return true;
}

export function toNumber(value) {
  if (value === null || value === undefined || typeof value === "boolean") return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function extractFirstNumber(row, keys) {
  for (const key of keys) {
    if (key in row && row[key] !== null && row[key] !== undefined && typeof row[key] !== "boolean") {
      const n = Number(row[key]);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

export function extractFirstString(row, keys, fallback) {
  for (const key of keys) {
    if (row[key]) return String(row[key]);
  }
  return fallback;
}
