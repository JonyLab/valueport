# ValuePort · 估值钟摆与资产看板

Repository: `JonyLab/valueport`. The Cloudflare Worker and D1 database retain their existing names, `valuation-pendulum` and `pendulum-db`.

## Overview

A Cloudflare Worker serving a **multi-user valuation-pendulum watchlist** platform. Each user
gets a private dashboard to manage their own watchlist and a public read-only board at
`/b/<slug>`. Users register with a one-time activation code issued by the station-master
(owner). Live stock quotes and search hints are proxied server-side from Tencent Finance
(`qt.gtimg.cn` / `smartbox.gtimg.cn`), so the browser never makes cross-origin requests.
Sessions are stateless HMAC-signed cookies (`SESSION_SECRET`). The owner backend is gated by
`ADMIN_PASSWORD`.

**Real-time quotes:** if `LONGBRIDGE_APP_KEY` / `LONGBRIDGE_APP_SECRET` / `LONGBRIDGE_ACCESS_TOKEN` are set as Worker secrets, `/api/quotes` pulls real-time prices from LongPort/Longbridge OpenAPI over its WebSocket long-connection (OTP → auth → QuerySecurityQuote cmd 11, parsed in `src/longbridge.js`); any symbol it can't return falls back to Tencent's delayed feed. Without the secrets it's Tencent-only. The access token expires — refresh it in the Longbridge developer portal and re-run `wrangler secret put LONGBRIDGE_ACCESS_TOKEN`.

**Languages:** the UI is bilingual (中文 / English). Switch language in the board's Settings tab; login, register and valuation pages have their own switcher; the choice persists in `localStorage` (`pendulum_lang`) and defaults to the browser language. Dictionaries live in `public/shared/i18n.js`; the owner backend (`/owner`) is Chinese-only.

## Entry Points

| URL | Description |
|-----|-------------|
| `/login` | User login page — successful sign-in, or opening this page with an existing session, takes you to your Watchlist at `/b/<slug>` |
| `/register` | New-user registration (requires an activation code); currently opens `/portfolio` after registration |
| `/b/<slug>` | The board page — read-only for visitors; the signed-in owner edits items via dialogs and opens Settings (top-right) for text/colors/board config |
| `/app` | Legacy entry — 302 redirect to your `/b/<slug>` (or `/login`) |
| `/owner` | Station-master backend with a side menu — Overview (usage dashboard), Users (activity table + password reset), Activation codes (issue, filter by used / unused, see who redeemed) |
| `/portfolio` | Signed-in user's Portfolio — linked broker accounts (Longbridge / IBKR Flex / Tiger / Schwab / E*TRADE / Webull / manual + CSV), total assets and holdings mapped onto the board's valuation zones |
| `/macro` | Macro valuation dashboard |

Signing out clears the browser session cache and replaces the current page with `/login`; it does not leave you on the board in read-only mode. Public board links remain available to visitors.

## Architecture

```
Cloudflare Worker (src/index.js)  — Hono router
│
├── src/auth.js        HMAC-SHA-256 stateless session tokens; signToken/verifyToken
│                      carry {role, uid} claims (role: "user" | "owner")
├── src/password.js    PBKDF2-SHA256 password hashing (hashPassword / verifyPassword)
├── src/codes.js       Unambiguous base32 activation-code generator (generateCode)
├── src/users.js       Username/slug validation and DB-row ↔ camelCase mapping
├── src/items.js       Watchlist item validation and DB-row ↔ camelCase mapping
├── src/quotes.js      Tencent Finance GBK response parsers (quotes + hints)
├── src/portfolio.js   Account, holdings, cash, history and allocation APIs
├── src/portfolio-storage.js  Encrypted asset storage and legacy-data backfill
├── src/crypto.js      AES-256-GCM helpers for assets, broker credentials and AI keys
├── src/ai.js          Valuation assistant and model configuration
├── src/web-search.js  Optional Tavily company search and source metadata
│
├── public/login.html  Login page
├── public/register.html  Registration page (activation code required)
├── public/index.html  Unified board page (visitor read-only / owner edit-in-place)
├── public/owner.html  Station-master backend (codes, users, password reset)
└── public/shared/
    ├── core.js        Pure business logic ESM module (pendulum math, no DOM)
    ├── gauge.js       Canvas/SVG gauge renderer
    ├── market.js      Map of market code → Chinese label (e.g. us→美股, sh→沪A)
    └── styles.css     Shared stylesheet

D1 database (binding: DB)
├── users             — id, username, pass_hash, pass_salt, board_slug, board_name, created_at
├── items             — id, user_id, ticker, name, symbol, fair_low, fair_high, mos, ext,
│                       sort_order, updated_at
├── settings          — (user_id, key) composite PK; public keys: default_mos, default_ext
│                       (new-stock defaults); internal: _ai_usage, _ai_active
├── activation_codes  — code (PK), used_by (user id), created_at, used_at
├── broker_accounts   — account owner, broker, name, encrypted credentials, sync status
├── holdings / cash_balances / portfolio_snapshots / portfolio_plans
│                     — encrypted asset payloads in data_enc; legacy value columns cleared
├── ai_models / ai_chats  — encrypted custom-model keys / saved assistant conversations
└── usage_daily / macro_series  — usage aggregates / macro indicator history
```

### Cookie names

| Cookie | Scope |
|--------|-------|
| `pendulum_user` | Authenticated user session (`{role:"user", uid:<id>}`) |
| `pendulum_owner` | Station-master session (`{role:"owner"}`) |

Both are `HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=604800`.

### Test workspace (`vitest.workspace.js`)

| Project | Runner | Covers |
|---------|--------|--------|
| `core` | Node (vitest default) | `test-core/*.test.js` — valuation logic, module dependencies, search validation and other pure helpers |
| `worker` | `@cloudflare/vitest-pool-workers` | `test/*.test.js` — APIs, authentication, encryption, migrations, brokers and AI integrations |

## Local Development

### Prerequisites

- Node.js 22+ and npm (required by the installed Wrangler version; CI also uses Node 22)
- Local D1 runs on your machine. The configured Workers AI binding calls Cloudflare remotely and requires account access; external model, search and broker integrations need their own credentials.

### Setup

```bash
npm install
```

Create `.dev.vars` in the project root (gitignored):

```ini
ADMIN_PASSWORD = "dev-pass"
SESSION_SECRET = "dev-secret-please-change"
CREDENTIALS_KEY = "<base64-encoded 32 random bytes>"
```

Generate `CREDENTIALS_KEY` once with `openssl rand -base64 32`, paste it into the ignored `.dev.vars`, and restrict the file to your user (`chmod 600 .dev.vars`). Keep the key stable: replacing it makes existing encrypted data unreadable. Optional local secrets include `ZHIPU_API_KEY` (shared GLM model) and `TAVILY_API_KEY` (valuation web search). Local values are not automatically uploaded to production.

Initialise the local D1 database (creates `.wrangler/state/v3/d1/`):

```bash
npm run db:init
```

For an existing local database, `db:init` does not add missing columns to existing tables. Apply the relevant migration files with `--local`; asset encryption also needs the backfill described in [Asset storage security](#asset-storage-security).

### Run locally

```bash
npm run dev
```

Then open:

- http://localhost:8787/login — user login
- http://localhost:8787/register — new-user registration
- http://localhost:8787/app — legacy redirect to your board (or `/login` if not authenticated)
- http://localhost:8787/owner — station-master backend (enter `dev-pass`)
- http://localhost:8787/b/\<slug\> — public board for a registered user

### Tests

```bash
npm test          # runs all vitest tests across core + worker projects
```

## Deployment (fresh)

The steps below require a Cloudflare account and `wrangler login` (run once).

```bash
# 1. Create the D1 database and note the database_id in the output
npx wrangler d1 create pendulum-db

# 2. Copy the database_id printed above into wrangler.toml:
#    database_id = "<the-id-from-step-1>"

# 3. Apply the schema to the remote database
npx wrangler d1 execute pendulum-db --remote --file=./schema.sql

# 4. Set secrets (you will be prompted to enter values)
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put SESSION_SECRET
# New environment only: generate and safely back up a random 32-byte base64 key.
openssl rand -base64 32 | npx wrangler secret put CREDENTIALS_KEY
npx wrangler secret put ZHIPU_API_KEY  # optional: shared GLM model
npx wrangler secret put TAVILY_API_KEY # optional: valuation web search
npx wrangler secret put GITHUB_TOKEN   # optional: file feedback as GitHub issues (see "Feedback")

# 5. Deploy
npm run deploy
```

After deploying:
1. Open `/owner` and log in with your `ADMIN_PASSWORD`.
2. Generate activation codes and share them with new users.
3. New users visit `/register`, enter their username, password, and activation code.

`wrangler.toml` currently points to the project's existing D1 database. For a separate deployment, replace the database IDs (including `[env.test]`) with your own. For an existing deployment, preserve the original `CREDENTIALS_KEY` and follow the migration instructions instead of generating a replacement.

## Continuous integration & deployment

- **CI (`test`)**: `.github/workflows/ci.yml` runs `npm ci` and `vitest run` (core + worker projects, using wrangler's `[env.test]`) on every push and pull request to `main`.
- **Production deployment**: handled automatically by **Cloudflare Workers Builds** on pushes to `main`. Worker runtime secrets (`ADMIN_PASSWORD`, `SESSION_SECRET`, …) stay in Cloudflare (`wrangler secret put`). An explicit manual release can deploy a reviewed local checkout with `npx wrangler deploy --env="" --keep-vars`.

### D1 migrations stay manual

CI never touches the database schema. When a commit adds a file under `migrations/`, apply it yourself **before** merging to `main` (new code may depend on the new columns/tables):

```bash
npx wrangler d1 execute pendulum-db --remote --file=./migrations/<file>.sql
```

**Usage dashboard** (`/owner`, `GET /api/owner/stats`, `src/usage.js`): read-only aggregates — users and invite codes, per-user watchlist / valuation cards / broker accounts / AI usage / last active, and the top-10 watched symbols. Daily AI requests and daily-active users come from the small `usage_daily` table (one row per user per day); "last active" is the settings key `_last_seen`, refreshed by `/api/me` at most every 10 minutes. Apply `migrations/2026-10-19-usage-daily.sql` once; until then the dashboard still loads and falls back to `_ai_usage` for today's AI count.

**Valuation-zone active alerts** (Board Settings → Valuation alerts, `src/alerts.js`, `public/shared/valuation-alerts.js`): per-user webhook notifications triggered when a watchlist stock enters selected valuation zones (default: Strike zone & Bubble), with per-item zone-transition tracking and configurable cooldown deduplication (`1–720` hours, default `24` hours). Webhook URLs must be public HTTPS endpoints, are encrypted at rest with AES-256-GCM (`CREDENTIALS_KEY`, AAD context `alerts:<user_id>`), and are never returned in plaintext. Supported out of the box for generic JSON webhooks as well as Slack, Discord, Feishu/Lark, DingTalk, and WeCom. Evaluated automatically on the hourly (`0 * * * *`) and daily (`30 22 * * *`) Worker cron triggers, or on demand via `POST /api/my/alerts/check` and `POST /api/my/alerts/test`. Apply `migrations/2026-12-01-valuation-alerts.sql` once on existing databases (fresh databases using `schema.sql` already include `alert_configs` and `alert_item_states`).

**Dynamic fundamental tracking & valuation calibration** (`src/fundamental-tracking.js`, `public/shared/fundamental-tracking.js`, `public/shared/valuation/calibrate.js`, `public/shared/board/calibration-ui.js`): automatically tracks US SEC EDGAR filings/XBRL, all-market annual & quarterly financial reports (Longbridge / Eastmoney), and source-grounded official IR / earnings news (`management_research_snapshots`) on the daily (`30 22 * * *`) cron or on demand via `POST /api/my/fundamentals/tracking/check`. Persists per-item tracking state in `fundamental_item_states` for watchlist badges & top radar strips, sends deduplicated Webhook digests reusing the user's encrypted alert webhook, and provides a 1-click Before → After live valuation calibration preview modal that records every manual or calibrated change into each valuation card's immutable revision timeline (`valuations[].history`). Apply `migrations/2026-12-01-fundamental-tracking.sql` once on existing databases (fresh databases using `schema.sql` already include `fundamental_item_states`).

## Migration (existing single-board DB to multi-user)

If you have an existing single-board deployment (pre-multi-user schema), run the migration
script **once** against your remote D1 database:

```bash
npx wrangler d1 execute pendulum-db --remote --file=./migrate-to-multiuser.sql
```

What the migration does:

- Creates `users` and `activation_codes` tables if they do not exist.
- Seeds a placeholder user (id=1, username `owner`, board slug `main`) with an **empty
  password** — this user cannot log in until their password is reset.
- Adds a `user_id` column to `items` (defaults to 1, attributing all existing items to the
  placeholder owner user).
- Rebuilds `settings` with the composite `(user_id, key)` primary key, migrating all existing
  settings rows to user 1.

After running the migration:

1. Make sure `ADMIN_PASSWORD` and `SESSION_SECRET` secrets are set (via `wrangler secret put`).
2. Deploy the new worker (`npm run deploy`).
3. Open `/owner`, log in with your `ADMIN_PASSWORD`.
4. Find the `owner` user in the Users table and click **Reset Password** to get a temporary
   password — the placeholder user has an empty password hash and cannot log in until reset.
5. Log in at `/login` as `owner` with the temporary password, then manage items/settings from
   your board page `/b/<slug>`.
6. Generate activation codes for additional users via `/owner`.

New deployments should use `schema.sql` directly and skip this migration entirely.

## Portfolio

Each user can link their own brokerage accounts on `/portfolio`. Holdings and cash are stored as a snapshot per account (`broker_accounts`, `holdings`, `cash_balances`), priced with the same quote source as the board (Longbridge first, Tencent fallback), converted with ECB reference FX rates (Frankfurter), and mapped onto the user's own board items to show how much of the portfolio sits in each valuation zone.

| Source | How | Freshness |
|--------|-----|-----------|
| Longbridge | User's own App Key / App Secret / Access Token → `GET /v1/asset/stock` + `/v1/asset/account` (`src/brokers/longbridge-assets.js`) | Live, on "Sync" |
| IBKR | Flex Web Service token + Activity Flex Query ID (Open Positions + Cash Report) → SendRequest / GetStatement (`src/brokers/ibkr-flex.js`) | End of day |
| Tiger Brokers | Tiger OpenAPI developer `tiger_id` + account + RSA private key (PKCS#1 or PKCS#8; optional token for TBHK) → signed `positions` + `prime_assets` (falls back to `assets` for global accounts) on `openapi.tigerfintech.com/gateway`, SHA1withRSA via WebCrypto (`src/brokers/tiger.js`) | Live, on "Sync" |
| Schwab | User's own Schwab developer app (App Key / Secret, callback `/api/my/portfolio/oauth/callback`) → OAuth2 code flow, access token refreshed automatically; `GET /trader/v1/accounts?fields=positions` (`src/brokers/schwab.js`) | Live; Schwab makes users sign in again every 7 days |
| E*TRADE | User's consumer key / secret → OAuth 1.0a (HMAC-SHA1, out-of-band verification code); account list → portfolio + balance (`src/brokers/etrade.js`) | Live; tokens expire at midnight US Eastern, so re-authorize daily |
| Webull | OpenAPI App Key / Secret (HMAC-SHA1 like the official SDK), optional account ID and region (US / HK) → `/account/positions` + `/account/balance` (`src/brokers/webull.js`) | Live, on "Sync" |
| Manual / CSV | Hand-entered rows, or a broker holdings export with English or Chinese headers (`src/brokers/csv.js`) | Whenever edited |

**Asset curve.** There is no historical data from brokers, so the curve is recorded going forward: a daily Cron Trigger (`wrangler.toml` `[triggers]`, 22:30 UTC — after the US close) syncs every linked broker account and writes one snapshot per user per day into `portfolio_snapshots` (total + each account, stored in USD, HKD and CNY at that day's FX). Opening the Portfolio page also refreshes today's row. It does not back-fill from today's holdings × past prices, because past positions were different.

**Holdings join the watchlist.** Every held symbol is added to the user's watchlist (unvalued, with their default margin of safety / bubble threshold) whenever holdings are synced, edited or imported, and when the Portfolio summary is read, so each holding has a detail page and can be valued.

**Target allocation.** Users can set an intended weight per symbol (percent of total assets, cash included) plus a cash target, stored as one JSON plan per user in `portfolio_plans`. Drift is flagged with the 5/25 rule: off target by more than `band` points (default 5) or more than `rel`% of the target (default 25), whichever is tighter. Suggested actions combine drift with the board's valuation zone (overweight + overvalued → trim; underweight + strike zone / undervalued → add; underweight but overvalued → wait), and targets for board items you don't hold yet show up as planned positions.

**Credentials** are validated, encrypted with AES-256-GCM (`src/crypto.js`) using the `CREDENTIALS_KEY` Worker secret, and never returned by any endpoint — the API only reports whether credentials exist plus the last four characters of the key / query ID. They are used only to read positions and balances.

### Asset storage security

Holdings (symbol, name, quantity, cost, currency and market), cash balances, historical asset amounts and target allocation plans are also encrypted with AES-256-GCM. Each write uses a random 12-byte IV; authenticated context binds asset payloads to their type, user, account and history date where applicable. The existing `CREDENTIALS_KEY` stays on the server. Encrypted writes clear the old value columns; invalid ciphertext or a missing/wrong key fails closed with HTTP 503. Portfolio APIs use `Cache-Control: no-store`, and the Portfolio page no longer stores financial snapshots in `sessionStorage`.

Passwords are salted PBKDF2-SHA256 hashes (currently 100,000 iterations), not reversible ciphertext. Account names, ownership metadata, watchlist items and saved AI chats are outside the asset encryption scope. The server can decrypt assets for authenticated requests; this is not end-to-end encryption. Old backups and database restore points may still contain earlier plaintext.

For an existing database, add the encryption columns **once**, deploy the new Worker while retaining its original key, then run the authenticated backfill until `remaining=0`:

```bash
npx wrangler d1 execute pendulum-db --remote --env="" --file=./migrations/2026-10-20-portfolio-encryption.sql
# Deploy the updated Worker before running the backfill.
# Supply ADMIN_PASSWORD securely through the environment, not command arguments.
node scripts/encrypt-portfolio.mjs --url=https://your-site
```

For local migration use `--local`, then `node scripts/encrypt-portfolio.mjs` (reads the local admin password from `.dev.vars`). Fresh databases using the current `schema.sql` already have the columns. See [the encryption rollout guide](docs/portfolio-encryption.md) for verification, key backup and recovery constraints.

Setup for an existing deployment:

```bash
# 1. New tables
npx wrangler d1 execute pendulum-db --remote --file=./migrations/2026-10-17-portfolio.sql
npx wrangler d1 execute pendulum-db --remote --file=./migrations/2026-10-17-portfolio-history.sql
npx wrangler d1 execute pendulum-db --remote --file=./migrations/2026-10-17-portfolio-plan.sql
npx wrangler d1 execute pendulum-db --remote --file=./migrations/2026-10-17-ai-models.sql
# 2. Only if this environment has no key or existing encrypted data:
# generate and back up a key. Never overwrite an existing CREDENTIALS_KEY.
openssl rand -base64 32 | npx wrangler secret put CREDENTIALS_KEY
```

These older table migrations are only for deployments missing those tables. Follow the asset-encryption migration and backfill above after the tables exist. For local dev, add `CREDENTIALS_KEY = "<base64 32 bytes>"` to `.dev.vars` and use `--local`.

## AI valuation assistant

Both AI features are grounded: `public/shared/valuation/facts.js` turns the annual reports into verified statements (revenue trend, loss years, negative free-cash-flow years, earnings / cash-flow stability verdicts, capex jumps, net cash, buyback / dilution trend, dividend record with yield and payout ratio plus a verdict on whether dividends are the main form of shareholder return — "no dividend record found" when neither the dividend history nor the quote has one; DDM is only recommended as the primary method for high-payout, long-running payers), and the prompts require every claim about stability, dividends, growth or debt to match them. **Business first.** Method recommendation starts from the business itself, the way Buffett, Munger and Lynch would: `/api/research` also returns the Longbridge company profile (business scope) and revenue mix by business and region, which `businessFacts()` states for the model. The model must first describe how the company makes money, what drives revenue and profit, and how cyclical and capital-heavy it is, then classify it into one of `BUSINESS_TYPES` in `src/ai.js` (cyclical / commodity, financial, utility, stalwart, fast grower, unprofitable / turnaround, asset play, asset-light platform — Lynch's categories plus financials and utilities), each with a valuation playbook (e.g. cyclicals: resource NAV or mid-cycle EV/EBITDA, never PEG on peak earnings). Methods a type should never use are removed server-side even if the model picks them. The picker shows the result as a "business profile" (type, how it makes money, drivers, what it means for valuation). Beyond fundamentals, both the method picker and the AI review also weigh **market research** and **master lenses**: `GET /api/research?symbol=` (`src/research.js`, cached 6 h per symbol because Longbridge throttles repeated calls) returns Longbridge analyst ratings (buy / overweight / hold / underweight / sell), the target-price range and the consensus EPS forecast (US and HK; none for A-shares). `marketViews()` turns that into statements (bullish share, target midpoint vs price, consensus EPS growth vs the latest annual EPS, forward P/E for US stocks only because HK reports are often in RMB), and `masterLenses()` applies published yardsticks — Graham (P/E ≤ 15, P/B ≤ 1.5, P/E × P/B ≤ 22.5, Graham number), Lynch (PEG) and Buffett-style (owner-earnings yield, five-year ROE consistency, net cash) — labelled "by X's method", never as the investor's own view. The prompts ask the model to weigh fundamentals, market views and lenses and to say which side it favours when they disagree. Replies are stripped of Markdown before display. The method picker has **Ask AI to recommend**: the model reads the company's business and financials and marks one primary method plus one or two cross-checks on the method cards (cached per stock for the session). Each saved valuation card has **AI review**: it sends the card's assumptions with the verified facts, the latest actuals (`latestMetrics`) and code-computed comparisons of each assumption against the latest value (`assumptionChecks`: below both cases / between / above both — the model only explains, it doesn't compare numbers) and stores the verdict on the card as `review` (validated in `src/items.js`). The valuation workbench has an **Ask AI** drawer: chat about the stock, and the model returns suggested inputs for the current method (conservative / optimistic, with reasons) that you preview and apply to the form with one click (undoable). The server sends the model the stock, the known financials and the current method's fields; the model replies with prose plus a ```json block, which `src/ai.js` validates against the field list. No native tool calling is needed, so any provider works.

**Per-user models.** Settings only configure; the AI panel switches. Under board settings → **AI models** a user adds their own OpenAI-compatible or Anthropic models (name, model, base URL, key; several allowed, stored in `ai_models` with the key encrypted by `CREDENTIALS_KEY`, never returned — only the last four characters). The model switcher at the top of the AI panel picks among the site default, a few Workers AI models (no setup) and those custom models; the choice applies to chat, method recommendations and reviews. Requests on the user's own key skip the site's daily limit. Base URLs must be https; "Test connection" sends one tiny request with the unsaved form values.

**Method-specific assumptions.** The assistant receives the company name/code and the selected method's current fields. Resource NAV / SOTP includes the resource asset and commodity-price fields supported by the form; suggested changes are validated and need the user's confirmation before application.

**Optional web search.** Set `TAVILY_API_KEY` to enable the **Web search / 联网搜索** toggle in the valuation chat drawer (off by default). Search sends only the company name/code and public keywords selected for the valuation method, not the user's question, holdings or form values. Tavily results are supplied to the model as untrusted reference material. Replies show numbered sources, available publication dates and the search date; saved chats retain source metadata rather than search excerpts. Search is limited to five sources and a 15-second timeout. Failures are reported explicitly; empty results are labelled honestly. This option currently applies to `/api/my/ai/valuation`, not every AI endpoint. The model itself still receives the normal chat and valuation context.

The site default provider is configured with:

| Var | Default | Notes |
|-----|---------|-------|
| `AI_PROVIDER` | `workers-ai` | `workers-ai` (uses the `[ai]` binding, no key), `openai` (any OpenAI-compatible API), `anthropic` |
| `AI_MODEL` | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` / `gpt-4o-mini` / `claude-sonnet-5-5` | Per provider |
| `AI_BASE_URL` | Official endpoint | For `openai` / `anthropic`; point at any compatible service |
| `AI_API_KEY` | — | Secret, for `openai` / `anthropic`: `npx wrangler secret put AI_API_KEY` |

Set `AI_PROVIDER` / `AI_MODEL` / `AI_BASE_URL` under `[vars]` in `wrangler.toml`. Optionally set `ZHIPU_API_KEY` (`npx wrangler secret put ZHIPU_API_KEY`, a free key from open.bigmodel.cn) to offer **Zhipu GLM-4.7-Flash** to everyone as an extra free model (`SITE_KEY_MODELS` in `src/ai.js`; requests to bigmodel.cn send `thinking: {type: "disabled"}`). The "add a model" form also has one-click templates for GLM-4.7-Flash and DeepSeek. Each user gets 100 AI messages per day on the site default / Workers AI. Workers AI runs on your Cloudflare account even in `wrangler dev`, so local chats count toward usage.

## Macro

`/macro` follows `docs/macro-design.md`: no forecasts, only how expensive each market is versus its own history ("water level") and long rates ("gravity"), ending at the user's own strike zone. `src/macro.js` pulls monthly series into `macro_series` — multpl (Shiller CAPE, 10-year Treasury, 10-year real yield), FRED public CSV (non-financial corporate equity and GDP for market cap / GDP; optional, 10 s timeout), eastmoney (all-A-share P/E since 2017, China 10-year) — at most once a week from the daily cron, or on the first request when the table is empty. Each indicator becomes a percentile of its own history; a market's level is the average "expensiveness" percentile, mapped to the five pendulum zones (0–10 strike … 90–100 bubble). Hong Kong is a placeholder until long Hang Seng valuation history is wired in.

```bash
npx wrangler d1 execute pendulum-db --remote --file=./migrations/2026-10-18-macro.sql
```

## Feedback → GitHub issues

Signed-in users see a feedback icon next to the language menu (board / stock detail, `/portfolio`, `/macro`). The dialog (`public/shared/feedback.js`, pure logic shared with the Worker in `public/shared/feedback-core.js`) asks for a type (Bug / Idea / Other → labels `bug` / `enhancement` / `question`), a title (3–120 chars), a description (≤ 5000) and, optionally, page info (path without query, language, viewport, user agent — never cookies, tokens or amounts). Issues are public, and the dialog says so.

- **Server-side filing (recommended).** Create a [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new) limited to the feedback repo with **Repository permissions → Issues: Read and write**, then:

  ```bash
  npx wrangler secret put GITHUB_TOKEN
  ```

  `POST /api/my/feedback` then creates the issue through the GitHub REST API with the ValuePort username in the body and returns the issue URL; the dialog shows a link to it. Each user can file 10 issues per day (`_feedback_usage` in `settings`). If GitHub rejects the labels (422) it retries once without them. The token is only sent to `api.github.com` — never logged or returned.
- **Without a token** the endpoint returns 501 and the dialog instead opens `https://github.com/<repo>/issues/new` with title, body and label prefilled (URL kept under 8,000 chars by trimming the description); the user files it with their own GitHub account.

The code's target repo still defaults to the legacy `JonyLab/watchlist`; set `FEEDBACK_REPO = "JonyLab/valueport"` under `[vars]` in `wrangler.toml` to target the renamed repository explicitly.

## API Reference

### Public

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/config?slug=<slug>` | Board data: `{board, items, settings}` for the given slug; 404 if unknown |
| GET | `/api/quotes?symbols=usAAPL,usGOOGL` | Live prices proxied from Tencent Finance |
| GET | `/api/hints?q=apple` | Search hints proxied from Tencent Finance |

### Auth

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/register` | `{username, password, code}` → sets user cookie; 400/409 on error |
| POST | `/api/login` | `{username, password}` → sets user cookie; 401 on failure |
| POST | `/api/logout` | Clears user cookie |
| GET | `/api/me` | `{username, board}` for current session; 401 if unauthenticated |

### User (requires `pendulum_user` cookie)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/my/items` | List current user's items |
| POST | `/api/my/items` | Create item → 201 `{ok, id}` |
| PUT | `/api/my/items/:id` | Update item; 404 if not owned |
| DELETE | `/api/my/items/:id` | Delete item; 404 if not owned |
| GET | `/api/my/settings` | Get current user's settings |
| PUT | `/api/my/settings` | Update settings (partial) |
| PUT | `/api/my/board` | `{slug, name}` → update board metadata; 409 on slug conflict |

### Portfolio (requires `pendulum_user` cookie; every query is scoped to the session's `uid`)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/my/portfolio?base=USD` | Accounts, holdings, cash, quotes, previous closes, FX rates into `base`, and the user's board items (fair ranges) |
| GET | `/api/my/portfolio/history?days=365` | Daily snapshots `{day, accountId (0 = total), USD, HKD, CNY}`, oldest first |
| GET | `/api/my/portfolio/accounts` | List accounts (`hasCreds`, `credHint`, `lastSyncAt`, `lastError`) — never credentials |
| POST | `/api/my/portfolio/accounts` | `{broker: "longbridge"\|"ibkr"\|"tiger"\|"schwab"\|"etrade"\|"webull"\|"manual", name, creds?}` → 201 `{ok, id, sync, needsAuth}`; broker accounts sync once immediately, except Schwab / E*TRADE which first go through `POST /accounts/:id/oauth/start` (→ authorize URL; Schwab returns to `GET /api/my/portfolio/oauth/callback`, E*TRADE finishes with `POST /accounts/:id/oauth/finish {verifier}`). Broker icons come from `GET /api/broker-logo/:broker` (official-site favicons proxied through the Worker) |
| PUT | `/api/my/portfolio/accounts/:id` | `{name?, creds?}` — rename / replace credentials |
| DELETE | `/api/my/portfolio/accounts/:id` | Delete the account and its snapshot |
| POST | `/api/my/portfolio/accounts/:id/sync` | Pull the latest snapshot from the broker; failures are stored in `lastError` |
| PUT | `/api/my/portfolio/accounts/:id/holdings` | Manual accounts only: replace `{positions, cash}` |
| GET | `/api/my/portfolio/plan` | `{plan: {targets: {symbol: pct}, cash, band, rel}}` (defaults when unset; also included in `GET /api/my/portfolio`) |
| PUT | `/api/my/portfolio/plan` | Replace the plan; weights 0–100, all targets + cash ≤ 100, `band` 0.5–30, `rel` 5–100 |
| POST | `/api/my/portfolio/accounts/:id/import` | Manual accounts only: `{text}` CSV → replaces positions, keeps cash; returns `{imported, unsupported, errors}` |

### AI (requires `pendulum_user` cookie)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/my/ai/models` | `{active, dailyLimit, webSearchAvailable, site, workers: [...], siteKey: [...], custom: [{id: "m:<n>", kind, name, model, baseUrl, keyHint}]}` — never keys |
| PUT | `/api/my/ai/active` | `{id: "default" \| "wa:<model>" \| "m:<n>"}` — switch the model in use |
| POST | `/api/my/ai/models` | `{provider: "openai"\|"anthropic", name, model, baseUrl, apiKey}` → 201 `{id}` (max 10) |
| PUT | `/api/my/ai/models/:n` | Same body; omit `apiKey` to keep the saved one |
| DELETE | `/api/my/ai/models/:n` | Delete; if it was in use, the site default is used again |
| POST | `/api/my/ai/models/test` | Same body (plus `id` to reuse a saved key); one tiny request without saving → `{ok, reply, ms, model}` or `{ok: false, error}` |
| GET | `/api/research?symbol=usAAPL` | Public. `{symbol, research: {rating: {buy, over, hold, under, sell, total, targetHigh, targetLow, prevClose, industry}, forecastEps: {median, mean, low, high}} \| null}`; cached 6 h |
| POST | `/api/my/ai/review` | `{lang, stock, method, valuedAt, fields, result:{low,high,price}, verified, metrics, comparisons}` → `{review:{overall: "hold"\|"watch"\|"broken", summary, checks:[{k, status, reason}], at}}`; 502 `bad_ai_output` if the model ignores the format; shares the daily limit |
| POST | `/api/my/ai/note` | `{lang, context (same shape as /ai/valuation, plus market, lenses), messages?, note?}` → `{note}`: draft of the valuation card's thesis note (why this valuation, key assumptions, what would break it); the user edits it before saving; shares the daily limit |
| POST | `/api/my/ai/brief` | `{lang, stock, verified, metrics, market, lenses}` → `{brief:{points:[≤3], risks:[≤2], at}}`: fundamentals summary shown at the top of the detail page's Fundamentals tab (owner only, on click, cached per session); 502 `bad_ai_output`; shares the daily limit |
| GET / PUT / DELETE | `/api/my/ai/chats?symbol=`, `/api/my/ai/chats`, `/api/my/ai/chats/:id` | AI assistant chat history per user and stock (`ai_chats`): list (newest first, ≤30 per stock, oldest pruned), read one `{chat:{messages:[{role, content, view?}]}}`, save `{id?, symbol, method, messages}` → `{id}` (with `id` overwrites your own chat), delete |
| POST | `/api/my/ai/method` | `{lang, stock, facts, methods:[{key,title,subtitle}]}` → `{reply, picks:[{key, role: "primary"\|"check", reason}]}`; shares the daily limit |
| POST | `/api/my/ai/valuation` | `{lang, messages:[{role,content}], context:{stock, method, mode, fields, facts}, webSearch?:boolean}` → `{reply, params, reasons, widgets?, research?}`; optional research contains status, search date and source metadata; search errors are explicit, with 503 if search is unconfigured and 504 on timeout; shares the site daily limit |

### Feedback (requires `pendulum_user` cookie)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/my/feedback` | `{server, repo}` — whether `GITHUB_TOKEN` is configured (never the token) and the target repo |
| POST | `/api/my/feedback` | `{type: "bug"\|"idea"\|"other", title, description?, meta?: {path, lang, viewport, ua}}` → `{ok, url, number}`; 400 invalid, 429 after 10/day, 501 `{error: "not_configured", repo}` without a token, 502 if GitHub fails |

### Macro (public)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/macro` | `{updatedAt, markets: [{key, level, zone, indicators: [{key, value, unit, date, since, pct, expensive, cheapHigh}]} \| {key, pending}], gravity: {us: {ey, y10, real}, hk: {ey, y10}, cn: {ey, y10}}}`; refreshes in the background when older than 7 days |

### Station-master (requires `pendulum_owner` cookie)

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/owner/login` | `{password}` → sets owner cookie; 401 on failure |
| POST | `/api/owner/logout` | Clears owner cookie |
| GET | `/api/owner/codes` | List all activation codes with usage status |
| POST | `/api/owner/codes` | `{count}` → mint 1-50 codes; returns `{ok, created:[...]}` |
| GET | `/api/owner/users` | List all registered users |
| POST | `/api/owner/users/:id/reset` | Reset a user's password → `{ok, password:"<temp>"}` |
| POST | `/api/owner/portfolio/encrypt` | `{limit?:number}` → `{migrated, remaining, done}`; authenticated, restartable legacy asset-encryption backfill, at most 100 rows per call |

Any unmatched `/api/*` path returns a JSON 404. All other paths are served from the `public/`
static-asset directory via the `ASSETS` binding.

## Notes

- `compatibility_flags = ["nodejs_compat"]` is required (already set in `wrangler.toml`) for
  the `TextDecoder("gbk")` used in GBK-encoded Tencent Finance responses.
- Quote and hint endpoints are proxied server-side to avoid browser CORS restrictions.
- Sessions are stateless: the worker holds no state beyond D1. Rotating `SESSION_SECRET`
  invalidates all existing sessions immediately.
- All user data operations are strictly isolated by `uid` extracted from the verified session
  token — a user cannot read or modify another user's items or settings.
