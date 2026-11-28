# Daneli Store — backend-enabled checkout

This project keeps payment and supplier credentials on a Node.js server. The browser never receives Digiflazz or ToyyibPay secret keys and cannot choose its own price.

## Important before going live

- ToyyibPay checkout is the payment method in this integration. A personal TNG number/QR is **not** used or verified by this flow. Configure a ToyyibPay merchant account and confirm its settlement destination with ToyyibPay; do not assume a payment gateway will settle to a personal phone number.
- Digiflazz prices are returned in IDR. The displayed MYR estimate is calculated from `IDR_PER_MYR` and `MARKUP_PERCENT`; set a current exchange rate and margin, and confirm the final customer-facing price yourself. The price list can change between checkout and supplier order.
- This starter intentionally has no product SKUs configured. Populate `PRODUCTS_JSON` only after confirming the matching Digiflazz SKU, game, region, package, and required customer-number format in your account. A wrong mapping can send a top-up to the wrong product/account.
- Do not launch until the callback is reachable over HTTPS and you have tested ToyyibPay and Digiflazz test mode end to end.

## Setup

1. Install Node.js 20+ and a persistent host with HTTPS and writable disk (SQLite database is stored at `./data/orders.sqlite`).
2. `npm install`
3. Copy `.env.example` to `.env`; set the secrets, `PUBLIC_BASE_URL`, `IDR_PER_MYR`, and a random `CALLBACK_TOKEN`.
4. Configure `PRODUCTS_JSON` as one-line JSON. Example shape (replace every placeholder with verified values):

   `{"mlbb-14":{"name":"MLBB 14 Diamonds","game":"Mobile Legends","currency":"Diamonds","amount":14,"sku":"YOUR_VERIFIED_SKU","customerNo":"{id}({zone})","idPattern":"^[0-9]{7,11}$","zonePattern":"^[0-9]{3,5}$"}}`

   For PUBG/Free Fire use `customerNo":"{id}"` and set appropriate verified ID patterns. `amount` is only the display denomination; supplier SKU is authoritative.
5. Set `DIGIFLAZZ_TESTING=false` and `TOYYIBPAY_SANDBOX=false` only after successful sandbox tests, merchant approval, and product mapping verification.
6. Run `npm start`; visit `/`.

## How checkout works

- `GET /api/catalog` reads the live Digiflazz price list (cached briefly), returns only configured/available SKUs and a server-calculated MYR quote.
- `POST /api/orders` validates game IDs, freezes the displayed quote into SQLite and creates a fixed-amount ToyyibPay bill.
- `POST /api/payment/callback?token=...` checks the secret callback token, bill/order reference, success status, and exact paid amount before starting supplier fulfillment. Duplicate callbacks are ignored using a durable processing lock and unique supplier reference.
- Digiflazz `Success` marks delivery, `Pending` is recorded for reconciliation, and `Failed` is recorded for manual review. A failed supplier order does not automatically refund a customer; handle refunds/retries under your merchant policy.
- `GET /api/orders/:reference` exposes only that order's public status.

The callback token is a defense-in-depth shared secret; also follow current ToyyibPay callback/IP verification recommendations and reconcile transactions from the merchant dashboard. Do not treat the browser redirect as proof of payment.

## Deployment and operations

- Keep `.env`, `data/`, and backups private; never commit them. Restrict server access and rotate credentials if exposed.
- Use a persistent database volume and backups. Add monitoring/reconciliation for paid orders with pending/failed supplier delivery.
- Configure a valid merchant category and callback URL in ToyyibPay. Callback URL is `${PUBLIC_BASE_URL}/api/payment/callback?token=${CALLBACK_TOKEN}`.
- Check current Digiflazz and ToyyibPay API documentation and your account's eligibility, rates, settlement settings, and regional product rules before launch.
