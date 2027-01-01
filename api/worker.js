// Mudrex Futures Practice API — Cloudflare Worker + D1 (strongly consistent)
// Real-app style REST API for paper trading. Each API key = one practice
// account (₹1,00,000 starting balance). Fees: 0.05% taker / 0.02% maker
// + 18% GST, deducted from the total balance on open and close.
// D1 binding required: DB (table: accounts(hash, state, updated_at))

const FEE = { taker: 0.05, maker: 0.02, gst: 0.18 };
const START_BALANCE = 100000;

function defaultState() {
  return {
    wallet: START_BALANCE, initialFund: START_BALANCE, totalFeesPaid: 0,
    fx: 86.0, takerFee: FEE.taker, makerFee: FEE.maker, gstRate: FEE.gst,
    selected: 'BANANAUSDT', interval: '15m', side: 'LONG', orderType: 'market',
    marginMode: 'Isolated', leverage: 3, oneClick: false, unitMode: 'amount',
    favorites: ['BANANAUSDT', 'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'DOGEUSDT', '1000PEPEUSDT'],
    positions: [], orders: [], history: [], lastFee: null, _savedAt: Date.now()
  };
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-API-Key, Authorization'
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json', ...CORS }
  });
}
function err(status, code, message) {
  return json({ ok: false, error: { code, message } }, status);
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function newApiKey() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const b64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return 'mpx_live_' + b64;
}

// Force primary reads so a trade is visible on the very next call
// (D1 replicas can lag a few seconds).
function primaryDb(env) {
  return env.DB.withSession ? env.DB.withSession('first-primary') : env.DB;
}
async function loadAccount(env, apiKey) {
  if (!apiKey) return null;
  const hash = await sha256Hex(apiKey);
  const row = await primaryDb(env).prepare('SELECT state FROM accounts WHERE hash = ?').bind(hash).first();
  if (!row) return null;
  return { hash, state: { ...defaultState(), ...JSON.parse(row.state) } };
}
async function saveAccount(env, hash, state) {
  state._savedAt = Date.now();
  state._rev = (Number(state._rev) || 0) + 1;
  await primaryDb(env).prepare(
    'INSERT INTO accounts (hash, state, updated_at) VALUES (?, ?, ?) ' +
    'ON CONFLICT(hash) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at'
  ).bind(hash, JSON.stringify(state), state._savedAt).run();
  return state;
}

const priceCache = new Map();
// Binance futures geo-blocks some server IPs, so fall back to Bitget -> Gate
// -> Binance public spot data. First source that answers wins.
async function fetchPrice(symbol) {
  const base = symbol.replace(/USDT$/, '');
  const tries = [
    async () => {
      const r = await fetch(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${symbol}`);
      if (!r.ok) return null;
      const d = await r.json();
      return { markPrice: Number(d.markPrice), indexPrice: Number(d.indexPrice),
               fundingRate: Number(d.lastFundingRate), nextFundingTime: Number(d.nextFundingTime), source: 'binance' };
    },
    async () => {
      const r = await fetch(`https://api.bitget.com/api/v2/mix/market/ticker?symbol=${symbol}&productType=USDT-FUTURES`);
      if (!r.ok) return null;
      const d = (await r.json()).data?.[0];
      if (!d) return null;
      return { markPrice: Number(d.markPrice || d.lastPr), indexPrice: Number(d.indexPrice || d.lastPr),
               fundingRate: Number(d.fundingRate || 0), nextFundingTime: Number(d.nextFundingTime || 0), source: 'bitget' };
    },
    async () => {
      const r = await fetch(`https://api.gateio.ws/api/v4/futures/usdt/tickers?contract=${base}_USDT`);
      if (!r.ok) return null;
      const d = (await r.json())?.[0];
      if (!d) return null;
      return { markPrice: Number(d.mark_price || d.last), indexPrice: Number(d.index_price || d.last),
               fundingRate: Number(d.funding_rate || 0), nextFundingTime: 0, source: 'gate' };
    },
    async () => {
      const r = await fetch(`https://data-api.binance.vision/api/v3/ticker/price?symbol=${symbol}`);
      if (!r.ok) return null;
      const d = await r.json();
      const px = Number(d.price);
      return { markPrice: px, indexPrice: px, fundingRate: 0, nextFundingTime: 0, source: 'binance-spot' };
    }
  ];
  for (const t of tries) {
    try {
      const out = await t();
      if (out && Number.isFinite(out.markPrice) && out.markPrice > 0) return out;
    } catch {}
  }
  return null;
}
async function getPrice(symbol, fresh = false) {
  const hit = priceCache.get(symbol);
  if (!fresh && hit && Date.now() - hit.at < 3000) return hit;
  const px = await fetchPrice(symbol);
  if (!px) return null;
  const out = { symbol, ...px, at: Date.now() };
  priceCache.set(symbol, out);
  return out;
}

function calcFee(state, notional, maker = false) {
  const pct = maker ? state.makerFee : state.takerFee;
  const base = notional * (pct / 100);
  const gst = base * (state.gstRate ?? FEE.gst);
  return { baseFee: base, gst, total: base + gst, pct };
}
function usedMargin(state) {
  return state.positions.reduce((s, p) => s + p.margin, 0)
       + state.orders.reduce((s, o) => s + o.margin, 0);
}
function available(state) { return Math.max(0, state.wallet - usedMargin(state)); }
function deductFee(state, amount, label) {
  const fee = Math.max(0, Number(amount) || 0);
  state.wallet = (Number(state.wallet) || 0) - fee;
  state.totalFeesPaid = (Number(state.totalFeesPaid) || 0) + fee;
  if (fee > 0) state.lastFee = { amount: fee, label, at: Date.now() };
  return fee;
}
function calcLiq(entry, side, lev) {
  const d = Math.max(0.002, (1 / lev) - 0.005);
  return side === 'LONG' ? Math.max(0, entry * (1 - d)) : entry * (1 + d);
}
function positionPnl(state, p, mark) {
  const mp = Number.isFinite(mark) ? mark : p.entry;
  const move = ((mp - p.entry) / p.entry) * (p.side === 'LONG' ? 1 : -1);
  const gross = p.notional * move;
  const estExitFee = calcFee(state, p.notional, false).total;
  const net = gross - p.entryFee - estExitFee + (p.fundingNet || 0);
  return { markPrice: mp, gross, estExitFee, net, roi: p.margin > 0 ? (net / p.margin) * 100 : 0 };
}
function accountView(state, marks = {}) {
  const equity = (Number(state.wallet) || 0) + state.positions.reduce((sum, p) => {
    const x = positionPnl(state, p, marks[p.symbol]);
    return sum + x.gross - x.estExitFee;
  }, 0);
  return {
    wallet: state.wallet, balance: state.wallet, available: available(state),
    usedMargin: usedMargin(state), equity, totalFeesPaid: state.totalFeesPaid || 0,
    lastFee: state.lastFee, openPositions: state.positions.length,
    openOrders: state.orders.length, currency: 'INR', mode: 'practice'
  };
}

function openPosition(state, { symbol, side, entry, margin, leverage, marginMode, tp, sl, maker }) {
  const notional = margin * leverage;
  const feeObj = calcFee(state, notional, maker);
  deductFee(state, feeObj.total, 'Entry fee + GST');
  const pos = {
    id: 'P' + Date.now() + Math.floor(Math.random() * 99),
    symbol, side, entry, margin, leverage, marginMode: marginMode || 'Isolated',
    notional, qty: (notional / state.fx) / entry,
    entryFee: feeObj.total, entryBaseFee: feeObj.baseFee, entryGst: feeObj.gst,
    feeDeductedOnOpen: true, fundingNet: 0,
    nextFundingAt: Date.now() + 8 * 3600 * 1000,
    tp: tp || 0, sl: sl || 0, liq: calcLiq(entry, side, leverage),
    at: new Date().toISOString()
  };
  state.positions.unshift(pos);
  return { pos, feePaid: feeObj.total };
}

function closePosition(state, p, exitPrice, reason = 'Manual Close', frac = 1) {
  const move = ((exitPrice - p.entry) / p.entry) * (p.side === 'LONG' ? 1 : -1);
  const cNot = p.notional * frac, cMar = p.margin * frac;
  const gross = cNot * move;
  const eFee = (p.entryFee || 0) * frac;
  const xFee = calcFee(state, cNot, false).total;
  const fNet = (p.fundingNet || 0) * frac;
  const unpaidEntryFee = p.feeDeductedOnOpen ? 0 : eFee;
  state.wallet = (Number(state.wallet) || 0) + gross;
  deductFee(state, xFee + unpaidEntryFee, unpaidEntryFee > 0 ? 'Exit + entry fee + GST' : 'Exit fee + GST');
  const net = gross - eFee - xFee + fNet;
  const trade = {
    symbol: p.symbol, side: p.side, leverage: p.leverage, entry: p.entry, exit: exitPrice,
    margin: cMar, gross, entryFee: eFee, exitFee: xFee, fees: eFee + xFee,
    funding: fNet, net, roi: cMar > 0 ? (net / cMar) * 100 : 0,
    reason, at: new Date().toISOString()
  };
  state.history.unshift(trade);
  if (frac >= 0.999) state.positions = state.positions.filter(x => x.id !== p.id);
  else {
    p.margin -= cMar; p.notional -= cNot; p.qty *= (1 - frac);
    p.entryFee -= eFee; p.fundingNet = (p.fundingNet || 0) - fNet;
  }
  return trade;
}

// Server-side engine: fill triggered orders, settle TP/SL/liquidation/funding.
async function runEngine(state) {
  const symbols = [...new Set([
    ...state.positions.map(p => p.symbol),
    ...state.orders.map(o => o.symbol)
  ])];
  const marks = {};
  for (const sym of symbols) {
    const t = await getPrice(sym);
    if (t) marks[sym] = t.markPrice;
  }
  let changed = false;
  for (let i = state.orders.length - 1; i >= 0; i--) {
    const o = state.orders[i], mp = marks[o.symbol];
    if (!Number.isFinite(mp)) continue;
    const trig = o.type === 'limit'
      ? (o.side === 'LONG' ? mp <= o.price : mp >= o.price)
      : (o.side === 'LONG' ? mp >= o.price : mp <= o.price);
    if (trig) {
      state.orders.splice(i, 1);
      openPosition(state, { ...o, entry: o.price, maker: o.type === 'limit' });
      changed = true;
    }
  }
  for (let i = state.positions.length - 1; i >= 0; i--) {
    const p = state.positions[i], mp = marks[p.symbol];
    if (!Number.isFinite(mp)) continue;
    const t = priceCache.get(p.symbol);
    if (p.nextFundingAt && Date.now() >= p.nextFundingAt && t && Number.isFinite(t.fundingRate)) {
      const fundAmt = p.notional * t.fundingRate * (p.side === 'LONG' ? -1 : 1);
      state.wallet = (Number(state.wallet) || 0) + fundAmt;
      p.fundingNet = (p.fundingNet || 0) + fundAmt;
      p.nextFundingAt = (t.nextFundingTime > Date.now()) ? t.nextFundingTime : Date.now() + 8 * 3600 * 1000;
      changed = true;
    }
    let reason = null;
    if (p.side === 'LONG' ? mp <= p.liq : mp >= p.liq) reason = 'Est. Liquidated';
    else if (p.tp > 0 && (p.side === 'LONG' ? mp >= p.tp : mp <= p.tp)) reason = 'Take Profit';
    else if (p.sl > 0 && (p.side === 'LONG' ? mp <= p.sl : mp >= p.sl)) reason = 'Stop Loss';
    if (reason) { closePosition(state, p, mp, reason); changed = true; }
  }
  return { marks, changed };
}

function normalizeSymbol(raw, fallback) {
  let s = String(raw || fallback || '').toUpperCase().trim();
  if (s && !s.endsWith('USDT')) s += 'USDT';
  return s;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });

    try {
      // ---- Public ----
      if (path === '/' || path === '/api/v1') {
        return json({
          ok: true, name: 'Mudrex Futures Practice API', version: '1.0', mode: 'practice',
          docs: 'POST /api/v1/register to get an API key, then send it as X-API-Key header.',
          endpoints: [
            'POST /api/v1/register', 'GET /api/v1/ticker?symbol=BANANAUSDT',
            'GET /api/v1/account', 'GET /api/v1/balance', 'GET /api/v1/positions',
            'GET /api/v1/orders', 'GET /api/v1/history', 'POST /api/v1/order',
            'POST /api/v1/position/close', 'DELETE /api/v1/order?id=',
            'POST /api/v1/reset', 'GET /api/v1/state', 'PUT /api/v1/state'
          ]
        });
      }
      if (path === '/api/v1/ticker' && request.method === 'GET') {
        const symbol = normalizeSymbol(url.searchParams.get('symbol'), 'BANANAUSDT');
        const t = await getPrice(symbol, true);
        if (!t) return err(502, 'PRICE_UNAVAILABLE', 'Live price unavailable for ' + symbol);
        const { at, ...pub } = t;
        return json({ ok: true, ...pub });
      }
      if (path === '/api/v1/register' && request.method === 'POST') {
        const apiKey = newApiKey();
        const hash = await sha256Hex(apiKey);
        const state = defaultState();
        await saveAccount(env, hash, state);
        return json({
          ok: true, apiKey,
          warning: 'Save this key now. It is shown once and cannot be recovered. Anyone with it can trade this practice account.',
          account: accountView(state)
        }, 201);
      }

      // ---- Authenticated ----
      const apiKey = request.headers.get('X-API-Key')
        || (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      const acct = await loadAccount(env, apiKey);
      if (!acct) return err(401, 'UNAUTHORIZED', 'Missing or invalid API key. Send X-API-Key header, or POST /api/v1/register to create one.');
      const { hash, state } = acct;
      const body = ['POST', 'PUT'].includes(request.method)
        ? await request.json().catch(() => ({})) : {};

      if (path === '/api/v1/state' && request.method === 'GET') {
        return json({ ok: true, state });
      }
      if (path === '/api/v1/state' && request.method === 'PUT') {
        const incoming = body.state;
        if (!incoming || typeof incoming !== 'object' || !Number.isFinite(Number(incoming.wallet))) {
          return err(400, 'BAD_STATE', 'Body must be { state: { wallet, positions, orders, history, ... } }');
        }
        // Revision check: a client may only overwrite the exact server
        // revision it last saw. Stale pages can never wipe newer trades.
        if (incoming._baseRev != null && state._rev != null && incoming._baseRev !== state._rev) {
          return json({ ok: true, applied: false, reason: 'server state changed since your last sync', state });
        }
        if (incoming._baseRev == null && (incoming._savedAt || 0) < (state._savedAt || 0)) {
          return json({ ok: true, applied: false, reason: 'server state is newer', state });
        }
        const merged = { ...defaultState(), ...incoming, _rev: state._rev };
        delete merged._baseRev;
        await saveAccount(env, hash, merged);
        return json({ ok: true, applied: true, rev: merged._rev, account: accountView(merged) });
      }

      const { marks, changed } = await runEngine(state);
      if (changed) await saveAccount(env, hash, state);

      if (path === '/api/v1/account' && request.method === 'GET') {
        return json({ ok: true, account: accountView(state, marks) });
      }
      if (path === '/api/v1/balance' && request.method === 'GET') {
        const a = accountView(state, marks);
        return json({ ok: true, balance: a.balance, available: a.available, usedMargin: a.usedMargin, equity: a.equity, currency: 'INR' });
      }
      if (path === '/api/v1/positions' && request.method === 'GET') {
        return json({
          ok: true,
          positions: state.positions.map(p => ({ ...p, ...positionPnl(state, p, marks[p.symbol]) }))
        });
      }
      if (path === '/api/v1/orders' && request.method === 'GET') {
        return json({ ok: true, orders: state.orders });
      }
      if (path === '/api/v1/history' && request.method === 'GET') {
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 50));
        return json({ ok: true, history: state.history.slice(0, limit) });
      }
      if (path === '/api/v1/order' && request.method === 'POST') {
        const symbol = normalizeSymbol(body.symbol, state.selected);
        const side = String(body.side || 'LONG').toUpperCase();
        if (side !== 'LONG' && side !== 'SHORT') return err(400, 'BAD_SIDE', 'side must be LONG or SHORT');
        const margin = Number(body.margin);
        if (!Number.isFinite(margin) || margin < 100) return err(400, 'BAD_MARGIN', 'margin must be at least ₹100');
        const leverage = Math.max(1, Math.min(100, Math.round(Number(body.leverage) || state.leverage)));
        const orderType = String(body.orderType || 'market').toLowerCase();
        if (!['market', 'limit', 'conditional'].includes(orderType)) return err(400, 'BAD_ORDER_TYPE', 'orderType must be market, limit or conditional');
        const tp = Number(body.tp) || 0, sl = Number(body.sl) || 0;
        const fee = calcFee(state, margin * leverage, orderType === 'limit').total;
        if (margin + fee > available(state) + 0.01) {
          return err(400, 'INSUFFICIENT_BALANCE',
            `Need ₹${(margin + fee).toFixed(2)} (margin ₹${margin.toFixed(2)} + fee/GST ₹${fee.toFixed(2)}), available ₹${available(state).toFixed(2)}`);
        }
        if (orderType === 'market') {
          const t = await getPrice(symbol, true);
          if (!t) return err(502, 'PRICE_UNAVAILABLE', 'Live price unavailable for ' + symbol);
          const { pos, feePaid } = openPosition(state, {
            symbol, side, entry: t.markPrice, margin, leverage,
            marginMode: body.marginMode || state.marginMode, tp, sl, maker: false
          });
          await saveAccount(env, hash, state);
          return json({ ok: true, type: 'market', entry: t.markPrice, feeDeducted: feePaid, position: pos, account: accountView(state, marks) }, 201);
        }
        const target = Number(body.price);
        if (!Number.isFinite(target) || target <= 0) return err(400, 'BAD_PRICE', 'price is required for limit/conditional orders');
        const order = {
          id: 'O' + Date.now(), symbol, side, type: orderType, price: target,
          margin, leverage, marginMode: body.marginMode || state.marginMode, tp, sl,
          at: new Date().toISOString()
        };
        state.orders.unshift(order);
        await saveAccount(env, hash, state);
        return json({ ok: true, type: orderType, order, account: accountView(state, marks) }, 201);
      }
      if (path === '/api/v1/order' && request.method === 'DELETE') {
        const id = url.searchParams.get('id') || body.id;
        const before = state.orders.length;
        state.orders = state.orders.filter(o => o.id !== id);
        if (state.orders.length === before) return err(404, 'ORDER_NOT_FOUND', 'No open order with id ' + id);
        await saveAccount(env, hash, state);
        return json({ ok: true, cancelled: id, account: accountView(state, marks) });
      }
      if (path === '/api/v1/position/close' && request.method === 'POST') {
        const key = String(body.id || body.symbol || '');
        const p = state.positions.find(x => x.id === key)
          || state.positions.find(x => x.symbol === normalizeSymbol(key));
        if (!p) return err(404, 'POSITION_NOT_FOUND', 'No open position for ' + (key || '(empty)'));
        const t = await getPrice(p.symbol, true);
        if (!t) return err(502, 'PRICE_UNAVAILABLE', 'Live price unavailable for ' + p.symbol);
        const frac = Math.max(0.01, Math.min(1, Number(body.fraction) || 1));
        const trade = closePosition(state, p, t.markPrice, 'API Close', frac);
        await saveAccount(env, hash, state);
        return json({ ok: true, trade, account: accountView(state, marks) });
      }
      if (path === '/api/v1/reset' && request.method === 'POST') {
        const fresh = {
          ...state, wallet: START_BALANCE, initialFund: START_BALANCE,
          totalFeesPaid: 0, lastFee: null, positions: [], orders: [], history: []
        };
        await saveAccount(env, hash, fresh);
        return json({ ok: true, account: accountView(fresh) });
      }

      return err(404, 'NOT_FOUND', 'Unknown endpoint: ' + request.method + ' ' + path);
    } catch (e) {
      return err(500, 'INTERNAL', String(e && e.message || e));
    }
  }
};
