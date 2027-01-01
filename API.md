# Mudrex Futures Practice Terminal — API

Live page: https://smartphone786687-spec.github.io/Trading/

This is a paper-trading (practice) terminal. No real money, no real orders.

## Cloud sync (same account on every device)

Tap **Sign in to sync** on the page and sign in with Google. Your balance,
fees paid, open positions, open orders and history are saved to Firestore
(`tradingAccounts/{your-uid}`) and load automatically on any device/browser
where you sign in with the same Google account. Only you can read/write your
own document (Firestore security rules). Cookies + localStorage remain as the
offline backup on each device. If two devices change data, the newest save wins.

Tap **Reset account** (then tap again to confirm) to reset to ₹1,00,000 and
clear positions, orders and history — locally and in the cloud.

## Practice API (JavaScript, on the page)

Any script or AI agent running on the page can trade through
`window.PracticeAPI` (alias `window.MudrexPracticeAPI`):

```js
// Account
PracticeAPI.getAccount()
// -> { wallet, available, usedMargin, equity, totalFeesPaid, lastFee,
//      openPositions, openOrders, cloudSynced, user }
PracticeAPI.getBalance()      // total balance after fees (INR)
PracticeAPI.getAvailable()    // available margin (INR)
PracticeAPI.getPositions()    // open positions with live gross/net P&L
PracticeAPI.getOrders()       // open limit/conditional orders
PracticeAPI.getHistory()      // closed trades: gross, fees, net, roi

// Market order (fee + 18% GST deducts from total balance immediately)
await PracticeAPI.placeOrder({
  symbol: 'BANANA',     // or 'BANANAUSDT'
  side: 'LONG',         // or 'SHORT'
  margin: 10000,        // INR, minimum 100
  leverage: 3,          // 1-100
  tp: 0, sl: 0          // optional take-profit / stop-loss price (USDT)
})
// -> { ok, entry, feeDeducted, account, position }

// Limit / conditional order (fee deducts when it fills)
await PracticeAPI.placeOrder({
  symbol: 'BTC', side: 'LONG', margin: 5000, leverage: 5,
  orderType: 'limit', price: 90000
})

// Close by position id or symbol; optional fraction (0.5 = close half)
PracticeAPI.closePosition('BANANA')
PracticeAPI.closePosition(positionId, 0.5)

// Reset to ₹1,00,000 and clear everything (syncs to cloud if signed in)
PracticeAPI.resetAccount()

// Cloud
await PracticeAPI.signIn()    // Google sign-in
await PracticeAPI.signOut()
await PracticeAPI.syncNow()   // force a cloud save
PracticeAPI.user()            // { email, uid } or null
```

Errors are thrown with a readable message, e.g. insufficient available
balance (margin + fee/GST), margin below ₹100, or live price unavailable.

## Notes

- Fees: 0.05% taker / 0.02% maker + 18% GST, deducted from the total
  balance on open and on close, like Mudrex INR futures.
- A public HTTP REST API (callable from outside a browser, Mudrex-style)
  needs a server component (e.g. a Cloudflare Worker or Firebase Cloud
  Functions) with API-key auth. The page API above covers in-browser and
  AI-agent use; ask before exposing any key-based endpoint publicly.
- Never share your Google account or any API key with withdrawal/trading
  permission on a real exchange.
