# NVG MINING Cloudflare Payments API

This Worker is intentionally separate from the existing website Worker.

## Configure secrets (never commit secret values)

Set these as Cloudflare Worker secrets for `nvg-payments-api`:

- `NOWPAYMENTS_API_KEY`
- `NOWPAYMENTS_IPN_SECRET`
- `SUPABASE_SERVICE_ROLE_KEY`

Non-secret variables are in `wrangler.toml`.

## Configure GitHub Actions deployment

After merging this branch into `main`, add these GitHub repository Actions secrets:

- `CLOUDFLARE_API_TOKEN` (Cloudflare API token with permission to edit Workers Scripts for this account)
- `CLOUDFLARE_ACCOUNT_ID`

The workflow deploys this Worker when `worker.js` or `wrangler.toml` changes on `main`, or when manually started from the Actions tab.

## Deploy manually

From this directory, run:

```sh
npx wrangler secret put NOWPAYMENTS_API_KEY
npx wrangler secret put NOWPAYMENTS_IPN_SECRET
npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY
npx wrangler deploy
```

Webhook URL:
`https://nvg-payments-api.misterabout2.workers.dev/api/nowpayments/ipn`

Health URL:
`https://nvg-payments-api.misterabout2.workers.dev/api/health`

## Important

- Deposits are credited only for signed NOWPayments IPNs with status `finished`, matching payment/order IDs, USD amount, currency, and received crypto amount.
- Supabase RPC enforces one-time ledger credit.
- Automatic withdrawals remain disabled until NOWPayments Mass Payouts is enabled and a separately secured approval/2FA flow is implemented.
- Confirm the NOWPayments account supports `usdttrc20` and `usdtbsc` before live testing.
- The existing static website Worker is not modified by this deployment.
