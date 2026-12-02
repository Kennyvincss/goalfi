# Deploying GoalFi (devnet)

GoalFi has three runtime pieces plus the services they talk to:

```
            ┌──────────────── Vercel ────────────────┐
 browser ──▶│ apps/web  (website + REST API /api/*)  │──┐
            └────────────────────────────────────────┘  │
                                                        ├──▶ Postgres (Neon or Supabase)
            ┌──── Railway / Render / Fly (Docker) ───┐  │
Telegram ◀─▶│ apps/bot  (bot + background workers)   │──┘
            └────────────────────────────────────────┘
 both ──▶ Solana devnet RPC (pm-AMM program)      web ──▶ Supabase Storage (evidence files)
```

- **The website** runs on Vercel (serverless).
- **The bot** must run on a host that keeps a process alive. It also runs the scheduler, the
  transaction reconciler and the price indexer, so the bot is how challenges move from active to
  in-review on time and how prices get recorded.
- **Vercel's filesystem is not persistent**, so evidence uploads must go to Supabase Storage.

Do the steps in order. Budget about an hour.

---

## 0. Accounts you need

| Service | Used for | Free tier OK? |
|---|---|---|
| GitHub | the repo (already there) | yes |
| [Vercel](https://vercel.com) | website | yes (Hobby) |
| [Neon](https://neon.tech) **or** [Supabase](https://supabase.com) | Postgres | yes |
| [Supabase](https://supabase.com) | evidence file storage | yes |
| [Railway](https://railway.app) (or Render / Fly.io) | Telegram bot + workers | Railway has a trial; Render workers are paid |
| Telegram | the bot (via @BotFather) | yes |
| Optional: [Helius](https://helius.dev) / QuickNode | reliable devnet RPC | yes |

You also need Node 22 and pnpm 10 on your computer, for one-time setup commands:

```bash
corepack enable
```

```bash
git clone https://github.com/Kennyvincss/goalfi.git && cd goalfi && git checkout claude/kind-fermat-utm571 && pnpm install
```

> **Branch:** everything so far is on `claude/kind-fermat-utm571`. Merge it into `main` (open a pull
> request on GitHub and merge it) before step 5, because Vercel deploys `main` to production by default.

---

## 1. Database (Postgres)

**Option A, Neon via Vercel (simplest):** after creating the Vercel project in step 5, open
*Storage → Create → Neon*. Vercel then sets `DATABASE_URL` for you. You still run the migrations below.

**Option B, Supabase or Neon directly:** create a project and copy its connection string.

- For **migrations**, use the *direct* connection (Supabase: "Session" / port 5432; Neon: the
  non-`-pooler` host).
- For the **website and bot** at runtime, use the *pooled* connection (Supabase: "Transaction" / port 6543;
  Neon: the `-pooler` host). If you ever see `prepared statement ... already exists` errors, switch
  runtime to the direct URL.

Create the tables and the categories. This is one time, from your computer:

```bash
DATABASE_URL="postgresql://…direct-connection…" pnpm --filter @goalfi/db migrate:deploy
```

```bash
DATABASE_URL="postgresql://…direct-connection…" pnpm --filter @goalfi/db seed
```

Run `migrate:deploy` again whenever a new migration is added to `packages/db/prisma/migrations`.
The seed only inserts the 7 categories; it never creates users or fake activity.

---

## 2. Evidence storage (Supabase Storage)

1. In Supabase: **Storage → New bucket**, name it `evidence`, and keep it **private** (do not tick "Public").
   GoalFi serves files only through its own authorized `/api/evidence/files/:id` route.
2. **Project Settings → API**: copy the **Project URL** (`SUPABASE_URL`) and the **service_role** key
   (`SUPABASE_SERVICE_ROLE_KEY`). The service_role key is a full-access secret: put it only in
   server env vars, never in a `NEXT_PUBLIC_` variable.

---

## 3. Platform market-authority key (devnet)

This key creates and resolves the pm-AMM markets. It never touches user funds.

```bash
pnpm --filter @goalfi/chain keygen
```

This writes `.devnet-keys/authority.json` (git-ignored). Its `secret` field is the value for
`GOALFI_MARKET_AUTHORITY_SECRET`, and `publicKey` is the address.

- **Fund it with devnet SOL** (it pays rent for each new market's accounts): go to
  <https://faucet.solana.com>, paste the `publicKey`, and request 2–5 SOL. Top it up when market creation
  starts failing with "insufficient lamports".
- Treat the secret like a password: store it only in Vercel and bot-host env vars.
- **Never** reuse a devnet key on mainnet.

Test USDC (mUSDC) is needed by **users** who fund markets or trade, not by this key. How testers get
mUSDC is documented on <https://predict-pm-amm.dev> (its faucet couldn't be checked during development).

---

## 4. Telegram bot (BotFather)

In Telegram, open **@BotFather**:

1. `/newbot` → name `GoalFi` → pick a username, e.g. `GoalFiBot`. Copy the **token**: this is `TELEGRAM_BOT_TOKEN`.
2. `/setjoingroups` → choose your bot → **Enable** (required for “Add GoalFi to a group”).
3. Privacy mode can stay **enabled**; commands still work.
4. People connect Telegram from **Settings → Telegram → Connect through the GoalFi bot** (a one-time link that opens
   the bot). There's no "Log in with Telegram" button, so `/setdomain` isn't needed.

---

## 5. Website on Vercel

1. **Vercel → Add New → Project → Import** `Kennyvincss/goalfi`.
2. **Root Directory:** `apps/web`. Vercel detects Next.js and the pnpm workspace and installs
   from the repo root automatically. Leave Build/Install commands at their defaults.
   Under *Settings → General*, keep **“Include files outside the root directory in the Build Step”** enabled
   (it is by default). The website imports `packages/*`.
3. **Environment Variables:** add the ones marked “web” in the [reference table](#environment-variable-reference).
   Set `GOALFI_APP_URL` to the URL you'll use (e.g. `https://goalfi.vercel.app`; change it later if needed).
   Optional: add `ENABLE_EXPERIMENTAL_COREPACK=1` so Vercel uses exactly pnpm 10.28.0 from `package.json`.
4. **Deploy.**
5. If your final domain differs from what you entered, update `GOALFI_APP_URL`, then
   **Deployments → … → Redeploy**. `NEXT_PUBLIC_*` values are baked in at build time, so
   *any* change to them needs a redeploy.
6. Go back to BotFather and run `/setdomain` (step 4.4).

The build doesn't need database access. Pages connect to the database only when requested.

---

## 6a. Free option: run the bot inside the website (no Railway)

Instead of a separate always-on server, Telegram can deliver bot messages straight to the website,
and a free scheduler (cron-job.org) calls the website every minute to run the background jobs.

1. In Vercel → **Settings → Environment Variables**, add:
   - `TELEGRAM_RUN_ON_VERCEL` = `1`
   - `TELEGRAM_WEBHOOK_SECRET` = a random string of 16+ letters/numbers (e.g. from a password generator, no symbols)
   - `CRON_SECRET` = another random string of letters/numbers
   - make sure `GOALFI_APP_URL` is your exact `https://…` site address
2. **Redeploy** the site.
3. Sign up at <https://cron-job.org> (free) → **Create cronjob**:
   - URL: `https://<your-site>/api/cron/tick`
   - Schedule: **every 1 minute**
   - **Advanced → Headers**: add header `Authorization` with value `Bearer <your CRON_SECRET>`
   - Save. Its history should show status **200**.
4. Within a minute the scheduler registers the bot with Telegram automatically. Send `/start` to your bot.

Don't also run the Railway bot with the same token: pick one mode. To switch back to Railway later,
remove `TELEGRAM_RUN_ON_VERCEL` (the standalone bot takes over the connection when it starts).

## 6b. Paid option: bot + workers on Railway (Docker)

The repo ships `apps/bot/Dockerfile`. It builds from the **repo root** and runs
`pnpm --filter @goalfi/bot start`. It needs no inbound port in the default long-polling mode.

**Railway**
1. **New Project → Deploy from GitHub repo →** `Kennyvincss/goalfi`.
2. In the service's **Variables**, add `RAILWAY_DOCKERFILE_PATH=apps/bot/Dockerfile` plus every variable
   marked “bot” in the [reference table](#environment-variable-reference). Use the same `DATABASE_URL`,
   authority secret and cluster settings as Vercel.
3. Keep the root directory `/` (the Dockerfile needs the whole workspace). Deploy.
4. Logs should show `[bot] @YourBot polling`. Send the bot `/start` in Telegram to check it.

**Render:** create a **Background Worker**, choose Runtime *Docker*, set Dockerfile Path `apps/bot/Dockerfile`
and Docker Build Context `.`, then add the same env vars.

**Fly.io:** run `fly launch --dockerfile apps/bot/Dockerfile --no-deploy` from the repo root, then
`fly secrets set KEY=value …` for each variable, then `fly deploy`.

**Run exactly one bot instance.** Telegram long polling allows only one consumer per token. (The
workers are idempotent, so a brief overlap during a redeploy is harmless.)

**Optional webhook mode** (instead of polling): set `TELEGRAM_WEBHOOK_URL=https://<bot-host>/telegram`,
`TELEGRAM_WEBHOOK_SECRET=<random string>` and `PORT=8080`, and expose that port publicly. Health check: `GET /healthz`.

---

## 7. Scheduler

The bot process already runs the scheduler every minute, so nothing else is required.

If you can't run the bot yet, Vercel Cron can call the same tick (`GET /api/cron/tick`). Set `CRON_SECRET`
in Vercel (Vercel sends it as `Authorization: Bearer …` automatically), then add `apps/web/vercel.json`:

```json
{ "crons": [{ "path": "/api/cron/tick", "schedule": "*/5 * * * *" }] }
```

Sub-daily schedules need a **Vercel Pro** plan; Hobby allows only one run per day, which is too slow for
challenge deadlines. Running both the bot and the cron at once is safe.

---

## 8. Make yourself a platform admin

Sign up on the website first, then run this once against the database (Neon/Supabase SQL editor):

```sql
UPDATE users SET role = 'PLATFORM_ADMIN' WHERE username = 'your_username';
```

`/admin` then shows platform stats and the audit log. It returns 404 for everyone else.

---

## 9. Smoke test (about 10 minutes)

1. Open the site → **Sign up**. Then **Settings → Telegram**: the login widget appears (this confirms `/setdomain` worked).
2. **Settings → Solana wallet** → connect Phantom (switched to *Devnet*) → **Link this wallet** → sign.
3. **Telegram page → Start the bot**, then **Add GoalFi to a group**. The bot replies “now connected” in the group.
4. **Create challenge** → pick a template → *No market* → confirm. It appears on **Discover**, and the
   group gets an announcement within ~10 s.
5. With a second account: join, upload evidence. Verifiers get a Telegram message with **✅ Approve**.
6. Create a challenge with a **YES/NO market** → confirm. The market is created on-chain (watch for the
   “Fund the market” panel) → deposit mUSDC from the linked wallet → the challenge goes live.
7. Open the market → buy YES with a small amount → it appears in **Portfolio**.
8. After the end date, the dispute window and all reviews: the admin resolves, then the winner claims in Portfolio.

---

## 10. Optional: connected accounts (challenges that verify themselves)

Participants connect an account, GoalFi syncs their activity, and challenges built on it need no
verifiers and settle automatically. What can be verified (see `docs/CONNECTED_ACCOUNTS.md`):

| Source | Metrics | Setup |
|---|---|---|
| **Lichess** | chess games played, puzzles solved | none beyond `ACCOUNT_TOKEN_KEY` |
| **GoalFi** | community members | none |
| **Telegram** | members of the community's linked group | the bot (already set up) |
| **Google Health** (Fitbit, Pixel Watch) | steps, distance, running distance, floors, heart-zone minutes, workouts, wake-up time | Google Cloud OAuth client |
| **Withings** (watches, trackers) | steps, distance | Withings developer app |
| **Oura** (ring) | steps, workouts, running distance, wake-up time | Oura API application |
| **GitHub** | daily contributions | GitHub OAuth app |

**a. The key (required for any account).** In Vercel add `ACCOUNT_TOKEN_KEY` = 32+ random letters
and numbers (e.g. from a password generator), then Redeploy. Lichess is now on.

**b. Google Health.**
1. In [Google Cloud Console](https://console.cloud.google.com) create a project, then
   **APIs & Services → Library → Google Health API → Enable**.
2. **OAuth consent screen**: External, app name GoalFi, your email. Add the scopes
   `https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly` and
   `https://www.googleapis.com/auth/googlehealth.sleep.readonly`. Leave it in **Testing** and add each
   tester's Google address under *Test users* (up to 100). Opening it to everyone requires Google's
   app verification.
3. **Credentials → Create credentials → OAuth client ID → Web application**. Authorized redirect URI:
   `https://<your-site>/api/accounts/google/callback`.
4. In Vercel add `GOOGLE_HEALTH_CLIENT_ID` and `GOOGLE_HEALTH_CLIENT_SECRET`, then Redeploy.

**c. GitHub.**
1. GitHub → **Settings → Developer settings → OAuth Apps → New OAuth App**. Homepage URL: your site.
   Authorization callback URL: `https://<your-site>/api/accounts/github/callback`.
2. Copy the **Client ID**, click **Generate a new client secret**, and add both to Vercel as
   `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`. Redeploy.

**d. Withings.**
1. Create a free account at **developer.withings.com**, open the developer dashboard, and create an application
   (public API integration). Callback URL: `https://<your-site>/api/accounts/withings/callback`.
2. Copy the **Client ID** and **Secret** into Vercel as `WITHINGS_CLIENT_ID` and `WITHINGS_CLIENT_SECRET`. Redeploy.
GoalFi reads only data recorded by Withings watches and trackers (phone-only step counts are ignored).

**e. Oura.**
1. Sign in at **cloud.ouraring.com**, go to **API Applications → New application**. Redirect URI:
   `https://<your-site>/api/accounts/oura/callback`. Enable the scopes **personal**, **daily** and **workout**.
2. Copy the **Client ID** and **Client Secret** into Vercel as `OURA_CLIENT_ID` and `OURA_CLIENT_SECRET`. Redeploy.
Workouts logged by hand in the Oura app are ignored. Note: Oura's API only returns data for members with an active
Oura membership.

The same metric can come from several sources (e.g. steps from Google Health, Withings or Oura). If someone connects
more than one, each day counts once, using the higher value.

Admin → System status shows each source as on/off with the exact redirect address.

How it works: the scheduler syncs each participant every ~10 minutes while a challenge runs and for
2 hours after it ends (devices upload late). Each day's value becomes approved evidence; a changed
value adds a new row that supersedes the old one. Settlement waits for the grace period and the
dispute window, then resolves the market with the computed outcome.

---

## 11. Alerts, monitoring and the emergency stop (recommended before launch)

**Email alerts.** GoalFi alerts platform admins when automatic settlement fails, a market can't be created,
a settlement is stuck, an override needs approval, or the market key is low on SOL. Alerts always appear in
GoalFi's notifications (and in Telegram, if you linked it). To also get them by email:

1. Create a free account at [resend.com](https://resend.com) with the email address you want alerts at.
2. In Resend → **API Keys**, create a key.
3. In Vercel → Settings → Environment Variables add `RESEND_API_KEY` (the key) and `GOALFI_ALERT_EMAIL`
   (your email; several are allowed, separated by commas). Redeploy.

Until you verify your own domain in Resend, emails come from `onboarding@resend.dev` and Resend only delivers them
to the address of your Resend account. After verifying a domain, set `GOALFI_ALERT_FROM`, e.g. `GoalFi <alerts@yourdomain.com>`.

**Uptime monitor.** If the scheduler stops, nothing inside GoalFi can tell you, so use an outside monitor:

1. Create a free account at [UptimeRobot](https://uptimerobot.com) or [Better Stack](https://betterstack.com).
2. Add an HTTP monitor for `https://<your-site>/api/health`, checking every 5 minutes.

It answers 200 when everything is fine and 503 when the database is down or the scheduler hasn't run for 10 minutes,
so the monitor emails you.

**Second admin.** Overriding a result against the evidence on a market holding 100 or more (in its currency) needs a
second platform admin's approval. Make a trusted person an admin (step 8). Change the amount with
`GOALFI_OVERRIDE_APPROVAL_USDC`, or set it to `off` to switch the rule off (not recommended).

**Notifications on the website.** Signed-in users see a bell with their unread count; it checks every 20 seconds
and pings (pop-up and sound) when something new arrives. Under **Notifications → Alerts** each person can turn on
phone and desktop alerts, which arrive even when GoalFi isn't open (browser push). This needs no setup: GoalFi creates
its push keys the first time they're needed. On iPhone, people first add GoalFi to their Home Screen (Safari → Share →
Add to Home Screen). Push is sent by the scheduler, so alerts arrive within about a minute. Optional: set your own
`VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` (from `npx web-push generate-vapid-keys`); changing keys later means people
turn alerts on again.

**Emergency stop.** Admin → **Emergency stop** pauses trading and funding on GoalFi's screens, market creation and
settlement, and shows a banner on every page. Claims from settled markets keep working. Turn it off in the same place.

## Environment variable reference

| Variable | Web | Bot | Example / notes |
|---|:-:|:-:|---|
| `DATABASE_URL` | ✓ | ✓ | pooled Postgres URL (see step 1) |
| `GOALFI_APP_URL` | ✓ | ✓ | `https://goalfi.vercel.app`, used in links and in the wallet-link message domain |
| `GOALFI_CLUSTER` | ✓ | ✓ | `devnet` |
| `GOALFI_RPC_URL` | ✓ | ✓ | `https://api.devnet.solana.com` or a private devnet RPC URL |
| `GOALFI_MARKET_AUTHORITY_SECRET` | ✓ | ✓ | secret from step 3 (**secret**) |
| `NEXT_PUBLIC_GOALFI_CLUSTER` | ✓ | | `devnet` (must match `GOALFI_CLUSTER`) |
| `NEXT_PUBLIC_GOALFI_RPC_URL` | ✓ | | RPC used by browsers. It's public, so use a key restricted to your domain, or the public endpoint |
| `TELEGRAM_BOT_TOKEN` | ✓ | ✓ | from BotFather (**secret**). The web app uses it to verify Telegram logins |
| `NEXT_PUBLIC_TELEGRAM_BOT_USERNAME` | ✓ | | `GoalFiBot` (no @) |
| `STORAGE_DRIVER` | ✓ | ✓ | `supabase` |
| `SUPABASE_URL` | ✓ | ✓ | `https://xxxx.supabase.co` |
| `SUPABASE_SERVICE_ROLE_KEY` | ✓ | ✓ | **secret** |
| `SUPABASE_BUCKET` | ✓ | ✓ | `evidence` |
| `CRON_SECRET` | optional | | only with Vercel Cron (step 7) |
| `TELEGRAM_RUN_ON_VERCEL` | free mode | | `1` to run the bot inside the website (step 6a) |
| `TELEGRAM_WEBHOOK_SECRET` | free mode | webhook mode | 16+ letters/numbers |
| `CRON_SECRET` (again) | free mode | | required in free mode; the scheduler sends it |
| `TELEGRAM_WEBHOOK_URL` / `PORT` | | optional | standalone bot webhook mode only |
| `ACCOUNT_TOKEN_KEY` | optional | optional | 32+ random characters, encrypts connected-account tokens (**secret**). Turns on Lichess. Changing it disconnects everyone |
| `GOOGLE_HEALTH_CLIENT_ID` / `GOOGLE_HEALTH_CLIENT_SECRET` | optional | optional | Google OAuth client (step 10b; secret is **secret**) |
| `WITHINGS_CLIENT_ID` / `WITHINGS_CLIENT_SECRET` | optional | optional | Withings developer app (step 10d; secret is **secret**) |
| `OURA_CLIENT_ID` / `OURA_CLIENT_SECRET` | optional | optional | Oura API application (step 10e; secret is **secret**) |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | optional | optional | GitHub OAuth app (step 10c; secret is **secret**) |
| `GOALFI_CONTACT_EMAIL` | recommended | | contact address shown on /privacy and /terms (Google's sign-in review requires one) |
| `TRUST_MIN_ACCOUNT_DAYS` | optional | optional | days before a new account can join challenges with a market and count as a community member (default `7`; set `0` while testing with brand-new accounts) |
| `RESEND_API_KEY` | recommended | optional | sends admin alerts by email through Resend (step 11) |
| `GOALFI_ALERT_EMAIL` | with `RESEND_API_KEY` | optional | where alert emails go (comma-separated) |
| `GOALFI_ALERT_FROM` | optional | optional | sender for alert emails once your domain is verified in Resend (default `GoalFi alerts <onboarding@resend.dev>`) |
| `GOALFI_OVERRIDE_APPROVAL_USDC` | optional | | overrides of markets holding at least this much need a second platform admin (default `100`; `off` disables) |
| `GOALFI_CREATOR_PAYS_MARKET_SETUP` | optional | | `off` makes GoalFi's market key pay each market's setup cost; by default the challenge's creator pays it from their wallet |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | optional | optional | browser push keys; generated automatically and stored in the database when not set |
| `GOALFI_ENABLE_MAINNET` | | | `I_UNDERSTAND_THE_RISKS` only when switching to mainnet. See “Mainnet” below |

---

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Telegram login button missing or “Bot domain invalid” | Run BotFather `/setdomain` with the exact site domain, and set `NEXT_PUBLIC_TELEGRAM_BOT_USERNAME`, then redeploy |
| “Market creation is not configured on this server” | `GOALFI_MARKET_AUTHORITY_SECRET` is missing on Vercel |
| “On-chain market creation failed … insufficient lamports” | Fund the authority address with devnet SOL (step 3), then press **Retry** on the challenge |
| Wallet linking fails with a signature error | `GOALFI_APP_URL` doesn't match the domain you're on |
| Prices never update / challenges stay “active” after the end date | The bot isn't running (or no Vercel Cron); check the bot logs |
| Trades stuck as “pending” in Portfolio | Normal for a few seconds; the bot's reconciler confirms them. If they persist, check the bot logs and `GOALFI_RPC_URL` |
| Evidence uploads fail on Vercel | `STORAGE_DRIVER=supabase` and its keys aren't set (local storage doesn't work on Vercel) |
| Public RPC errors / 429 rate limits | Use a dedicated devnet RPC (Helius/QuickNode) for both RPC variables |
| `DATABASE_URL is not set` at runtime | Add it in Vercel for the Production (and Preview) environment, then redeploy |

---

## Mainnet (real USDC)

Mainnet means real money. Before switching, read `docs/MAINNET_READINESS.md`. Above all, get legal advice
for the countries your users are in: real-money prediction markets are regulated or banned in many places.
Start with a small, invite-only beta.

**What happens to devnet challenges.** On its first run after the switch, the scheduler closes every unfinished
devnet market. Their challenges carry on and are settled from evidence, but without the market. Challenges still
waiting for their market to be funded are cancelled. Hosts are told, and admins get one summary alert. Finished
devnet markets stay as history with a "closed test market" note. If you can, let devnet challenges finish first.

**Switching, step by step:**

1. **A new market wallet.** In Phantom, add a **new** account named e.g. "GoalFi mainnet". Never reuse the devnet
   key. Send it about **0.05 SOL**. Creators pay each market's setup cost themselves (see below), so this wallet only
   pays the tiny fees for settling markets. Export its private key (Phantom → the account → Settings → Show private
   key).
2. **A mainnet RPC.** In Helius, copy your **mainnet** URL: `https://mainnet.helius-rpc.com/?api-key=YOUR-KEY`.
   In Helius, limit the key to your site's domain, because browsers can see it.
3. **Vercel → Settings → Environment Variables:** set these (and the same on Railway, if the bot runs there).

   | Variable | Value |
   |---|---|
   | `GOALFI_CLUSTER` | `mainnet-beta` |
   | `NEXT_PUBLIC_GOALFI_CLUSTER` | `mainnet-beta` |
   | `GOALFI_RPC_URL` | your Helius mainnet URL |
   | `NEXT_PUBLIC_GOALFI_RPC_URL` | your Helius mainnet URL |
   | `GOALFI_MARKET_AUTHORITY_SECRET` | the new wallet's private key |
   | `GOALFI_ENABLE_MAINNET` | `I_UNDERSTAND_THE_RISKS` |
   | `TRUST_MIN_ACCOUNT_DAYS` | delete it (back to 7 days) |

4. **Redeploy**, then open Admin → System status. You want "Solana network ✅ mainnet-beta", the market key's
   SOL balance, and "Launch: network" saying real USDC.
5. **Test with a small amount yourself first.** Create a challenge with a 5 USDC market, buy 1 USDC of YES from a
   second account, and let it settle and claim. Each person needs a little real SOL (about 0.01) for fees and USDC
   on Solana in Phantom, with Testnet Mode **off**.

**Who pays for creating markets.** Creating a market on Solana needs a one-off storage deposit (about 0.02 SOL)
plus a network fee. By default the **challenge's creator pays it** from their own wallet: on the challenge page they
press "Set up the market" and approve one transaction. In that transaction their wallet sends GoalFi's key the exact
cost, measured just before, and GoalFi's key creates the market. It's all or nothing, and GoalFi's key stays the
only one that can settle it. To have GoalFi's key pay instead (the old behaviour), set
`GOALFI_CREATOR_PAYS_MARKET_SETUP=off` and keep more SOL in the market wallet (0.5 SOL or so).

**Going back to devnet:** set the same variables back to their devnet values and remove `GOALFI_ENABLE_MAINNET`.
Mainnet markets are then closed the same way.

GoalFi refuses to start on mainnet without `GOALFI_ENABLE_MAINNET=I_UNDERSTAND_THE_RISKS`, so a typo can't
switch networks by accident.
