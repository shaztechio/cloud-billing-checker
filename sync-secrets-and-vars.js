#!/usr/bin/env node
/**
 * Upload key=value pairs from a .env file to GitHub Actions secrets and variables using `gh`.
 *
 * Uses only Node.js built-ins (Node 20+).
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const USAGE = `Usage: node sync-secrets-and-vars.js [options]

Options:
  -f, --file <path>      Path to .env file (default: .env)
  -R, --repo <owner/repo> Target GitHub repository
  -e, --env <name>       Target GitHub Actions environment
      --dry-run          Print actions without calling gh
      --rename-github    Rename GITHUB_* keys to GH_* (reserved prefix)
      --vars <keys>      Comma-separated env keys to upload as Actions variables
      --skip <keys>      Comma-separated env keys to skip
  -h, --help             Show this help message`;

/**
 * Parse KEY=VALUE pairs from dotenv content. Last occurrence of a duplicate key wins.
 */
export function parseEnv(content) {
  const map = new Map();
  for (const rawLine of content.split(/\r?\n/)) {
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
 * Determine which env entries should be skipped, set (as secret or variable), or rejected before invoking gh.
 */
export function planSecrets(entries, { skip = [], vars = [], renameGithub = false } = {}) {
  const skipSet = new Set(skip);
  const varSet = new Set(vars);
  const actions = [];
  const errors = [];

  for (const [rawKey, value] of entries) {
    const target = varSet.has(rawKey) ? "variable" : "secret";
    if (skipSet.has(rawKey)) {
      actions.push({ rawKey, secretName: rawKey, target, value, status: "skip", reason: "in --skip list" });
      continue;
    }
    if (!value) {
      actions.push({ rawKey, secretName: rawKey, target, value, status: "skip", reason: "empty value" });
      continue;
    }

    let secretName = rawKey;
    if (/^GITHUB_/i.test(secretName)) {
      if (renameGithub) {
        secretName = secretName.replace(/^GITHUB_/i, "GH_");
      } else {
        errors.push({
          rawKey,
          message:
            'GitHub Actions forbids secret and variable names starting with "GITHUB_". Re-run with --rename-github (maps to GH_*) or add it to --skip.',
        });
        continue;
      }
    }

    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(secretName)) {
      errors.push({
        rawKey,
        message: `Invalid GitHub ${target} name "${secretName}".`,
      });
      continue;
    }

    actions.push({ rawKey, secretName, target, value, status: "set" });
  }

  return { actions, errors };
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const {
    fileExists = existsSync,
    readFile = (p) => readFileSync(p, "utf8"),
    runGh = (args, input) => spawnSync("gh", args, { input, encoding: "utf8" }),
    stdout = (msg) => console.log(msg),
    stderr = (msg) => console.error(msg),
  } = deps;

  const { values: opts } = parseArgs({
    args: argv,
    options: {
      file: { type: "string", short: "f", default: ".env" },
      repo: { type: "string", short: "R" },
      env: { type: "string", short: "e" },
      "dry-run": { type: "boolean", default: false },
      "rename-github": { type: "boolean", default: false },
      vars: { type: "string", default: "" },
      skip: { type: "string", default: "" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (opts.help) {
    stdout(USAGE);
    return 0;
  }

  if (!fileExists(opts.file)) {
    stderr(`File not found: ${opts.file}`);
    return 1;
  }

  const skip = opts.skip
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const vars = opts.vars
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const entries = parseEnv(readFile(opts.file));
  const { actions, errors } = planSecrets(entries, {
    skip,
    vars,
    renameGithub: opts["rename-github"],
  });

  for (const err of errors) {
    stderr(`ERROR ${err.rawKey}: ${err.message}`);
  }

  let failed = 0;

  for (const action of actions) {
    if (action.status === "skip") {
      stdout(`SKIP  ${action.rawKey} (${action.reason})`);
      continue;
    }

    const tag = action.target === "variable" ? "[var]" : "[secret]";
    const nameLabel =
      action.secretName === action.rawKey
        ? action.secretName
        : `${action.rawKey} -> ${action.secretName}`;
    const label = `${tag} ${nameLabel}`;

    if (opts["dry-run"]) {
      stdout(`DRY   ${label}`);
      continue;
    }

    const ghArgs = [action.target, "set", action.secretName];
    if (opts.repo) ghArgs.push("--repo", opts.repo);
    if (opts.env) ghArgs.push("--env", opts.env);

    const res = runGh(ghArgs, action.value);
    if (res.error) {
      stderr(`ERROR ${label}: ${res.error.message}`);
      return 1;
    }
    if (res.status !== 0) {
      stderr(
        `ERROR ${label}: ${(res.stderr || res.stdout || `gh ${action.target} set failed`).trim()}`
      );
      failed++;
    } else {
      stdout(`SET   ${label}`);
    }
  }

  return errors.length > 0 || failed > 0 ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await main();
  process.exit(code);
}
