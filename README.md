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
| `CLOUDFLARE_API_TOKEN` | Cloudflare API Token with **Account → Billing: Read** |
| `CLOUDFLARE_ACCOUNT_ID` | Your Cloudflare Account ID |
| `CLOUDFLARE_INCLUDE_SUBSCRIPTIONS` | `true` (default) to include fixed monthly plan fees, or `false` |
| `GITHUB_PERSONAL_USER` | Defaults to `shazron` |
| `GITHUB_PERSONAL_TOKEN` | Fine-grained PAT with **Plan (read)** (or fallback `GITHUB_TOKEN`) |
| `GITHUB_ORG` | Defaults to `shaztechio` |
| `GITHUB_ORG_TOKEN` | PAT with org **Billing (read)** / org owner access (or fallback `GITHUB_TOKEN`) |
| `BLACKSMITH_API_TOKEN` | Created via `blacksmith org-token create` (optional if logged in interactively) |
| `SLACK_WEBHOOK_URL` | Slack Incoming Webhook URL for the target channel |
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
   - `GITHUB_PERSONAL_TOKEN`
   - `GITHUB_ORG_TOKEN`
   - `BLACKSMITH_API_TOKEN`
   - `SLACK_WEBHOOK_URL`
   - `MONTHLY_BUDGET_USD` (optional)
3. The workflow in `.github/workflows/daily-billing-tally.yml` runs daily at **00:00 UTC (08:00 AM UTC+8)** on Node.js 22. You can also trigger it manually from the **Actions** tab with `dry_run: true` to test.
