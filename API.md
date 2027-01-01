# Mudrex Futures Practice API

Real-app style REST API for the practice terminal. Paper trading only — no real money.

**Base URL:** `https://mudrex-practice-api.smartphone786687.workers.dev`
**Webpage:** https://smartphone786687-spec.github.io/Trading/

Each API key is one practice account with ₹1,00,000 starting balance, stored on the
server (Cloudflare Worker + D1). Connect the same key in the webpage
(**Connect API** button) on any phone/browser and the same balance, positions,
orders and history load there. Fees: 0.05% taker / 0.02% maker + 18% GST,
deducted from the total balance on open and close. TP/SL/liquidation/funding
are checked server-side on every API call.

## Auth

Send your key in a header on every call except register/ticker:

```
X-API-Key: mpx_live_...
```
(`Authorization: Bearer mpx_live_...` also works.)

Create a key (shown once — save it, it cannot be recovered; anyone with the
key can trade that practice account):

```bash
curl -X POST https://mudrex-practice-api.smartphone786687.workers.dev/api/v1/register
```

## Endpoints

| Method | Endpoint | Description |
|---|---|---|
| POST | `/api/v1/register` | Create API key + ₹1,00,000 account |
| GET | `/api/v1/ticker?symbol=BANANAUSDT` | Live mark price (public, no key) |
| GET | `/api/v1/account` | Wallet, available, used margin, equity, fees paid |
| GET | `/api/v1/balance` | Balance summary |
| GET | `/api/v1/positions` | Open positions with live P&L, net, ROI |
| GET | `/api/v1/orders` | Open limit/conditional orders |
| GET | `/api/v1/history?limit=50` | Closed trades with fees/net/ROI |
| POST | `/api/v1/order` | Place market/limit/conditional order |
| POST | `/api/v1/position/close` | Close position (`id` or `symbol`, optional `fraction`) |
| DELETE | `/api/v1/order?id=...` | Cancel open order |
| POST | `/api/v1/reset` | Reset account to ₹1,00,000, clear everything |
| GET/PUT | `/api/v1/state` | Full account state (used by the webpage to sync) |

## Examples

```bash
KEY=mpx_live_your_key_here
BASE=https://mudrex-practice-api.smartphone786687.workers.dev

# Account
curl -H "X-API-Key: $KEY" $BASE/api/v1/account

# Market long: ₹10,000 margin, 3x, BANANA
curl -X POST -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"symbol":"BANANA","side":"LONG","margin":10000,"leverage":3}' \
  $BASE/api/v1/order

# Limit order with TP/SL
curl -X POST -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"symbol":"BTC","side":"LONG","margin":5000,"leverage":5,"orderType":"limit","price":90000,"tp":95000,"sl":88000}' \
  $BASE/api/v1/order

# Close position
curl -X POST -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"symbol":"BANANA"}' $BASE/api/v1/position/close

# Reset account
curl -X POST -H "X-API-Key: $KEY" $BASE/api/v1/reset
```

Python (for an AI agent / bot):

```python
import requests
BASE = "https://mudrex-practice-api.smartphone786687.workers.dev"
H = {"X-API-Key": "mpx_live_your_key_here"}

print(requests.get(BASE + "/api/v1/account", headers=H).json())
r = requests.post(BASE + "/api/v1/order", headers=H,
                  json={"symbol": "BANANA", "side": "LONG", "margin": 10000, "leverage": 3})
print(r.json())
print(requests.get(BASE + "/api/v1/positions", headers=H).json())
```

## Order fields

- `symbol` — `BANANA` or `BANANAUSDT` (USDT added automatically)
- `side` — `LONG` or `SHORT`
- `margin` — INR, minimum ₹100; margin + fee/GST must fit available balance
- `leverage` — 1–100
- `orderType` — `market` (default), `limit`, `conditional`
- `price` — required for limit/conditional (fee deducts when it fills)
- `tp`, `sl` — optional take-profit / stop-loss prices
- `marginMode` — `Isolated` (default) or `Cross`

Errors return `{ "ok": false, "error": { "code": "...", "message": "..." } }`
with HTTP 400/401/404/502.

## In-page JavaScript API

On the webpage itself, `window.PracticeAPI` (alias `MudrexPracticeAPI`) trades
the same account from the browser console or a script on the page:

```js
PracticeAPI.getAccount()
await PracticeAPI.placeOrder({ symbol:'BANANA', side:'LONG', margin:10000, leverage:3 })
await PracticeAPI.closePosition('BANANA')
PracticeAPI.getPositions(); PracticeAPI.getHistory(); PracticeAPI.resetAccount()
PracticeAPI.apiBase; PracticeAPI.apiKey(); PracticeAPI.createApiKey(); PracticeAPI.connectApiKey(key)
```

## Server

Source: `api/worker.js` in this repo (Cloudflare Worker + D1 database
`mudrex-practice`). Live prices: Binance futures with Bitget/Gate/Binance-spot
fallbacks (Binance geo-blocks some server IPs). Google sign-in cloud sync
(Firestore) from the earlier version remains in the page code but is dormant;
the API key is the sync method now.
