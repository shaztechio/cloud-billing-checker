# Daily Billing Tally

Zero-dependency Node.js (20+, ESM) script that pulls month-to-date (MTD) and previous-day usage costs from:

- **Cloudflare** (Billable Usage API + optional fixed Subscriptions API)
- **GitHub Personal** (`shazron`)
- **GitHub Organization** (`shaztechio`)
- **Blacksmith.sh** (via `blacksmith` CLI JSON output for runner compute + storage)

and posts a daily Slack Block Kit digest via Incoming Webhook. No `npm install` required.

## Required Credentials & Permissions

| Variable | Where to get it / required permission |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | [Cloudflare API Tokens](https://dash.cloudflare.com/profile/api-tokens) → **Create Token** → **Create Custom Token** with **Account → Billing: Read** |
| `CLOUDFLARE_ACCOUNT_ID` | [Cloudflare Dashboard](https://dash.cloudflare.com/) — copy the 32-char ID from the URL (`dash.cloudflare.com/<ACCOUNT_ID>`) or right sidebar ([guide](https://developers.cloudflare.com/fundamentals/get-started/basic-tasks/find-account-and-zone-ids/)) |
| `CLOUDFLARE_INCLUDE_SUBSCRIPTIONS` | `true` (default) to include fixed monthly plan fees, or `false` |
| `GITHUB_PERSONAL_USER` | Defaults to `shazron` |
| `GITHUB_PERSONAL_TOKEN` | [New Fine-grained PAT](https://github.com/settings/personal-access-tokens/new) → **Account permissions → Plan: Read-only** (or fallback `GITHUB_TOKEN`) |
| `GITHUB_ORG` | Defaults to `shaztechio` |
| `GITHUB_ORG_TOKEN` | [New Fine-grained PAT](https://github.com/settings/personal-access-tokens/new) → set **Resource owner** to `shaztechio` → **Organization permissions → Administration: Read-only** (requires org owner / billing manager role), or [Classic PAT](https://github.com/settings/tokens/new) with `read:org` / `admin:org` (or fallback `GITHUB_TOKEN`) |
| `BLACKSMITH_API_TOKEN` | Create an API / org token in [Blacksmith Dashboard Settings](https://app.blacksmith.sh/settings) (or via CLI: `blacksmith org-token create --label daily-billing-tally`, see [Token types](https://docs.blacksmith.sh/blacksmith-cli/overview#token-types)) |
| `SLACK_WEBHOOK_URL` | [Slack API Apps](https://api.slack.com/apps) → **Create New App** → **Incoming Webhooks** → toggle **On** → **Add New Webhook to Workspace** ([guide](https://api.slack.com/messaging/webhooks)) |
| `MONTHLY_BUDGET_USD` | Optional total monthly budget in USD (`:warning:` at 80%, `:rotating_light:` at 100%) |

## Local Quick Start

1. Copy `.env.example` to `.env` and fill in your tokens:
   ```powershell
   Copy-Item .env.example .env
   ```
2. Run a dry run first:
   ```powershell
   node daily-tally.js --dry-run
   ```
   Add `--json` to inspect the exact Slack Block Kit payload, or `--date YYYY-MM-DD` to test a specific day.
3. Run the unit tests:
   ```powershell
   node --test
   ```
4. Post to Slack:
   ```powershell
   node daily-tally.js
   ```

> **Note:** On Windows, install the `blacksmith` CLI inside WSL or run via GitHub Actions if you don't have a native binary on `PATH`. Missing providers are reported cleanly without crashing the rest of the digest.

## GitHub Actions Setup

1. Push this directory to a GitHub repository (public or private).
2. Add the following repository **Secrets** under **Settings → Secrets and variables → Actions**:
   - `CLOUDFLARE_API_TOKEN`
   - `CLOUDFLARE_ACCOUNT_ID`
   - `GH_PERSONAL_TOKEN` (mapped to `GITHUB_PERSONAL_TOKEN` in the workflow — GitHub reserves the `GITHUB_` secret prefix)
   - `GH_ORG_TOKEN` (mapped to `GITHUB_ORG_TOKEN` in the workflow)
   - `BLACKSMITH_API_TOKEN`
   - `SLACK_WEBHOOK_URL`
   - `MONTHLY_BUDGET_USD` (optional)

   You can sync them directly from `.env` using the [GitHub CLI (`gh`)](https://cli.github.com/) (after `gh auth login`):
   ```powershell
   npm run secrets:dry-run
   npm run secrets:sync
   ```
   Run `node sync-secrets.js --help` for custom options such as `--repo` or `--env`.
3. The workflow in `.github/workflows/daily-billing-tally.yml` runs daily at **00:00 UTC (08:00 AM UTC+8)** on Node.js 24. You can also trigger it manually from the **Actions** tab with `dry_run: true` to test.
