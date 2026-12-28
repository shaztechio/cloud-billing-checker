# Daily Billing Tally

Zero-dependency Node.js (20+, ESM) tool that pulls month-to-date (MTD) and previous-day usage costs across multiple cloud accounts and posts a daily Slack Block Kit digest via Incoming Webhook:

- **Cloudflare** (multiple accounts — Billable Usage API + optional fixed Subscriptions API)
- **GitHub Personal** (multiple accounts — individual account billing usage)
- **GitHub Organizations** (multiple orgs — organization billing usage, with optional shared PAT reuse)
- **Blacksmith.sh** (single account — via `blacksmith` CLI JSON output for runner compute + storage)

No `npm install` required. Accounts are defined in `accounts.yaml` (validated against `accounts.schema.json`), while secret values live in `.env` locally or in a single `BILLING_SECRETS_JSON` secret in GitHub Actions.

## Quick Start (Local)

1. Copy `accounts.example.yaml` to `accounts.yaml` (gitignored) and list the accounts you want to monitor:
   ```bash
   cp accounts.example.yaml accounts.yaml
   ```
   Editors with YAML language server support automatically pick up `# yaml-language-server: $schema=./accounts.schema.json` for autocomplete and inline validation.

2. Generate `.env` (or safely merge new keys into an existing `.env`) directly from `accounts.yaml`:
   ```bash
   npm run env:init
   ```
   *(Run `node generate-env.js --help` for options like `--out .env.example`, `--force`, `--include-disabled`, or `--dry-run`.)*

3. Fill in your tokens and `SLACK_WEBHOOK_URL` in `.env` (or export them in your shell).

4. Validate your config and credentials:
   ```bash
   npm run validate
   npm run list-accounts
   ```

5. Run a dry run (no Slack message sent):
   ```bash
   npm run dry-run
   ```
   Useful flags: `--json` (print Slack Block Kit JSON), `--date YYYY-MM-DD`, `--group Work`, `--account cf-prod`, `--provider githubOrg`, `--show-skipped`, `--quiet`.

6. Post to Slack:
   ```bash
   npm start
   ```

7. Run unit tests:
   ```bash
   npm test
   ```

> **Note:** On Windows, install the `blacksmith` CLI inside WSL or run via GitHub Actions if you don't have a native binary on `PATH`.

## Configuration (`accounts.yaml` & `accounts.schema.json`)

See [`accounts.example.yaml`](accounts.example.yaml) for a full working template and [`accounts.schema.json`](accounts.schema.json) for the full Draft 2020-12 JSON Schema.

- **`defaults`**:
  - `concurrency`: max concurrent account checks (`1`–`20`, default `4`)
  - `monthlyBudgetUsd`: optional total USD monthly budget (`:warning:` at 80%, `:rotating_light:` at 100%)
  - `groupBy`: `"provider"` (default), `"group"`, or `"none"`
  - `showSkipped`: `false` (default) or `true` to display disabled accounts in Slack
- **`providers`**:
  - `cloudflare`: array of accounts (`enabled`, `accountId` or `accountIdEnv`, `tokenEnv`, optional `includeSubscriptions`, `id`, `name`, `group`, `budgetUsd`)
  - `githubPersonal`: array of accounts (`enabled`, `account` or `accountEnv`, `tokenEnv`, optional `id`, `name`, `group`, `budgetUsd`)
  - `githubOrg`: array of accounts (`enabled`, `account` or `accountEnv`, `tokenEnv`, optional `id`, `name`, `group`, `budgetUsd`)
  - `blacksmith`: single account object (`enabled`, optional `org` or `orgEnv`, `tokenEnv`, `bin`, `id`, `name`, `group`, `budgetUsd`)

### Required Provider Credentials

| Provider | Where to get it / required permission |
| --- | --- |
| **Cloudflare** | [Cloudflare API Tokens](https://dash.cloudflare.com/profile/api-tokens) → **Create Custom Token** with **Account → Billing: Read**. Copy the 32-char Account ID from the [Dashboard](https://dash.cloudflare.com/) URL. |
| **GitHub Personal** | [New Fine-grained PAT](https://github.com/settings/personal-access-tokens/new) → **Account permissions → Plan: Read-only**. |
| **GitHub Organization** | [New Fine-grained PAT](https://github.com/settings/personal-access-tokens/new) → **Resource owner** = your org → **Organization permissions → Administration: Read-only** (or Classic PAT with `read:org` / `admin:org`). Multiple orgs can share one `tokenEnv` if a single token covers them. |
| **Blacksmith.sh** | API / org token in [Blacksmith Dashboard Settings](https://app.blacksmith.sh/settings) (or `blacksmith org-token create --label daily-billing-tally`). |
| **Slack** | [Slack API Apps](https://api.slack.com/apps) → **Incoming Webhooks** → **Add New Webhook to Workspace** → `SLACK_WEBHOOK_URL`. |

## GitHub Actions Setup

No matter how many accounts you configure in `accounts.yaml`, GitHub Actions only needs **3 entries** (and zero workflow edits when adding accounts):

- **Variable**: `BILLING_CONFIG_YAML` — contents of your gitignored `accounts.yaml`
- **Secret**: `BILLING_SECRETS_JSON` — JSON object mapping each referenced `*Env` key to its secret value
- **Secret**: `SLACK_WEBHOOK_URL` — Slack Incoming Webhook URL

Sync all three directly from `accounts.yaml` + `.env` using the [GitHub CLI (`gh`)](https://cli.github.com/) (after `gh auth login`):

```bash
npm run secrets-and-vars:dry-run
npm run secrets-and-vars:sync
```

Run `node sync-secrets-and-vars.js --help` for options (`--repo`, `--env`, `--config`, `--file`, `--skip-config`, `--include-disabled`, `--allow-missing`).

The workflow in [`.github/workflows/daily-billing-tally.yml`](.github/workflows/daily-billing-tally.yml) runs daily at **00:00 UTC** on Node.js 24, installs the Blacksmith CLI automatically only when an enabled Blacksmith account is configured, and supports manual dispatch with `dry_run`, `group`, and `account` filters.

## License

[MIT](LICENSE)
