# Daily Billing Tally

Zero-dependency Node.js (20+, ESM) script that pulls month-to-date (MTD) and previous-day usage costs from:

- **Cloudflare** (Billable Usage API + optional fixed Subscriptions API)
- **GitHub Personal** (individual account billing usage)
- **GitHub Organization** (organization billing usage)
- **Blacksmith.sh** (via `blacksmith` CLI JSON output for runner compute + storage)

and posts a daily Slack Block Kit digest via Incoming Webhook. No `npm install` required. All providers are optional—unconfigured providers are skipped cleanly in the digest.

## Configuration & Required Credentials

| Variable | Where to get it / required permission |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | [Cloudflare API Tokens](https://dash.cloudflare.com/profile/api-tokens) → **Create Token** → **Create Custom Token** with **Account → Billing: Read** |
| `CLOUDFLARE_ACCOUNT_ID` | [Cloudflare Dashboard](https://dash.cloudflare.com/) — copy the 32-char ID from the URL (`dash.cloudflare.com/<ACCOUNT_ID>`) or right sidebar ([guide](https://developers.cloudflare.com/fundamentals/get-started/basic-tasks/find-account-and-zone-ids/)) |
| `CLOUDFLARE_INCLUDE_SUBSCRIPTIONS` | `true` (default) to include fixed monthly plan fees, or `false` |
| `GITHUB_PERSONAL_USER` | Your GitHub username (omit to skip personal billing) |
| `GITHUB_PERSONAL_TOKEN` | [New Fine-grained PAT](https://github.com/settings/personal-access-tokens/new) → **Account permissions → Plan: Read-only** (or fallback `GITHUB_TOKEN`) |
| `GITHUB_ORG` | Your GitHub organization slug (omit to skip organization billing) |
| `GITHUB_ORG_TOKEN` | [New Fine-grained PAT](https://github.com/settings/personal-access-tokens/new) → set **Resource owner** to your organization → **Organization permissions → Administration: Read-only** (requires org owner / billing manager role), or [Classic PAT](https://github.com/settings/tokens/new) with `read:org` / `admin:org` (or fallback `GITHUB_TOKEN`) |
| `BLACKSMITH_ENABLED` | `true` (default) to query Blacksmith.sh, or `false` to skip |
| `BLACKSMITH_API_TOKEN` | Create an API / org token in [Blacksmith Dashboard Settings](https://app.blacksmith.sh/settings) (or via CLI: `blacksmith org-token create --label daily-billing-tally`, see [Token types](https://docs.blacksmith.sh/blacksmith-cli/overview#token-types)) |
| `BLACKSMITH_ORG` | Optional Blacksmith organization slug for non-interactive login (defaults to `GITHUB_ORG` if set) |
| `SLACK_WEBHOOK_URL` | [Slack API Apps](https://api.slack.com/apps) → **Create New App** → **Incoming Webhooks** → toggle **On** → **Add New Webhook to Workspace** ([guide](https://api.slack.com/messaging/webhooks)) |
| `MONTHLY_BUDGET_USD` | Optional total monthly budget in USD (`:warning:` at 80%, `:rotating_light:` at 100%) |

## Local Quick Start

1. Copy `.env.example` to `.env` and fill in the providers you want to monitor:
   ```bash
   cp .env.example .env
   ```
2. Run a dry run first:
   ```bash
   node daily-tally.js --dry-run
   ```
   Add `--json` to inspect the exact Slack Block Kit payload, or `--date YYYY-MM-DD` to test a specific day.
3. Run the unit tests:
   ```bash
   node --test
   ```
4. Post to Slack:
   ```bash
   node daily-tally.js
   ```

> **Note:** On Windows, install the `blacksmith` CLI inside WSL or run via GitHub Actions if you don't have a native binary on `PATH`. Missing or disabled providers are reported cleanly without crashing the rest of the digest.

## GitHub Actions Setup

1. Fork or clone this repository into your own GitHub account or organization (public or private).
2. Add repository **Variables** under **Settings → Secrets and variables → Actions → Variables** for the providers you use (GitHub reserves the `GITHUB_` prefix for both secrets and variables):
   - `GH_PERSONAL_USER` (mapped to `GITHUB_PERSONAL_USER` in the workflow; optional)
   - `GH_ORG` (mapped to `GITHUB_ORG` in the workflow; optional)
   - `BLACKSMITH_ORG` (optional; defaults to `GH_ORG` if unset)
   - `BLACKSMITH_ENABLED` (optional; defaults to `true` — set to `false` if you don't use Blacksmith.sh)
   - `CLOUDFLARE_INCLUDE_SUBSCRIPTIONS` (optional; defaults to `true`)
   - `MONTHLY_BUDGET_USD` (optional; can alternatively be set as a Secret)
3. Add the corresponding repository **Secrets** under **Settings → Secrets and variables → Actions → Secrets**:
   - `CLOUDFLARE_API_TOKEN`
   - `CLOUDFLARE_ACCOUNT_ID`
   - `GH_PERSONAL_TOKEN` (mapped to `GITHUB_PERSONAL_TOKEN` in the workflow)
   - `GH_ORG_TOKEN` (mapped to `GITHUB_ORG_TOKEN` in the workflow)
   - `BLACKSMITH_API_TOKEN`
   - `SLACK_WEBHOOK_URL`
   - `MONTHLY_BUDGET_USD` (optional)

   You can sync secrets directly from `.env` using the [GitHub CLI (`gh`)](https://cli.github.com/) (after `gh auth login`):
   ```bash
   npm run secrets:dry-run
   npm run secrets:sync
   ```
   Run `node sync-secrets.js --help` for custom options such as `--repo` or `--env`.
4. The workflow in `.github/workflows/daily-billing-tally.yml` runs daily at **00:00 UTC** on Node.js 24 (edit the `cron` expression in the workflow file to change the schedule). You can also trigger it manually from the **Actions** tab with `dry_run: true` to test.

## License

[MIT](LICENSE)
