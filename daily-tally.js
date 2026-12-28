#!/usr/bin/env node
/**
 * Daily billing tally for Cloudflare, GitHub (personal & org), and Blacksmith.sh -> Slack.
 *
 * Zero-dependency Node.js (20+, ESM). Configured via accounts.yaml (or BILLING_CONFIG_YAML).
 */

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { main } from "./src/cli.js";

export { main };

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await main();
  process.exit(code);
}
