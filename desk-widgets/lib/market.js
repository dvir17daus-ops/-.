// Quotes from Yahoo Finance's public endpoints (no API key).
// Symbols use Yahoo's format: AAPL, ^GSPC, TA35.TA, ILS=X, BTC-USD, GC=F ...
//
// Yahoo rate-limits unauthenticated clients, so this module is careful:
//  - one "spark" request fetches every symbol at once (chunks of 20);
//  - results are cached in localStorage, shared by the market and ticker widgets;
//  - after a "429 Too Many Requests" it backs off for 10 minutes and keeps
//    showing the last good data;
//  - only if spark fails outright does it fall back to per-symbol requests,
//    sent one after another rather than all at once.
import { fetchText } from "./shell";

const CACHE_KEY = "desk-widgets:market:v1";
const BACKOFF_MS = 10 * 60 * 1000;

export const normalizeSymbols = (list) =>
  (list || []).map((s) => (typeof s === "string" ? { symbol: s } : s)).filter((s) => s && s.symbol);

const isNum = (v) => v !== null && v !== undefined && !isNaN(v);
const enc = encodeURIComponent;

export const chartUrl = (symbol, range, interval) =>
  "https://query1.finance.yahoo.com/v8/finance/chart/" +
  enc(symbol) +
  "?range=" + enc(range || "1d") +
  "&interval=" + enc(interval || "5m") +
  "&includePrePost=false";

export const sparkUrl = (symbols, range, interval) =>
  "https://query1.finance.yahoo.com/v8/finance/spark?symbols=" +
  symbols.map(enc).join(",") +
  "&range=" + enc(range || "1d") +
  "&interval=" + enc(interval || "5m");

// Currency sign: config override, else Yahoo's currency, else a guess from the symbol.
const SIGNS = { USD: "$", ILS: "₪", EUR: "€", GBP: "£", JPY: "¥" };
export function currencySign(sym, metaCurrency) {
  if (sym.currency !== undefined) return SIGNS[sym.currency] || sym.currency;
  const s = sym.symbol.toUpperCase();
  if (s[0] === "^" || /\.TA$/.test(s)) return ""; // index points / TASE prices in agorot
  if (metaCurrency) return SIGNS[metaCurrency] || "";
  const fx = s.match(/^(?:[A-Z]{3})?([A-Z]{3})=X$/);
  if (fx) return SIGNS[fx[1]] || "";
  if (/-USD$/.test(s) || /=F$/.test(s) || /^[A-Z.]+$/.test(s)) return "$";
  return "";
}

// series: { closes, timestamps, prev, price, currency, name, period }
export function makeRow(sym, series, nowMs) {
  const closes = (series.closes || []).filter(isNum);
  const stamps = (series.timestamps || []).filter((t, i) => isNum((series.closes || [])[i]));
  const price = isNum(series.price) ? series.price : closes[closes.length - 1];
  const prev = series.prev;
  if (!isNum(price)) throw new Error("no price for " + sym.symbol);
  const change = isNum(prev) ? price - prev : 0;
  const now = (nowMs || Date.now()) / 1000;
  const reg = series.period;
  const last = stamps[stamps.length - 1];
  return {
    symbol: sym.symbol,
    name: sym.name || series.name || sym.symbol,
    price,
    prev,
    change,
    pct: isNum(prev) && prev !== 0 ? (change / prev) * 100 : 0,
    closes,
    sign: currencySign(sym, series.currency),
    // Trading now? Use Yahoo's session times when we have them, else "fresh data".
    open: reg ? now >= reg.start && now < reg.end : isNum(last) ? now - last < 35 * 60 : null,
  };
}

export function parseChart(json, sym, nowMs) {
  const r = json && json.chart && json.chart.result && json.chart.result[0];
  if (!r) throw new Error("no data for " + sym.symbol);
  const meta = r.meta || {};
  const quote = (r.indicators && r.indicators.quote && r.indicators.quote[0]) || {};
  return makeRow(
    sym,
    {
      closes: quote.close || [],
      timestamps: r.timestamp || [],
      price: meta.regularMarketPrice,
      prev: isNum(meta.chartPreviousClose) ? meta.chartPreviousClose : meta.previousClose,
      currency: meta.currency,
      name: meta.shortName,
      period: meta.currentTradingPeriod && meta.currentTradingPeriod.regular,
    },
    nowMs
  );
}

// Spark responses come in two shapes; return { SYMBOL: series }.
export function parseSpark(json) {
  const out = {};
  if (json && json.spark && Array.isArray(json.spark.result)) {
    json.spark.result.forEach((r) => {
      const resp = r && r.response && r.response[0];
      if (!resp) return;
      const meta = resp.meta || {};
      const quote = (resp.indicators && resp.indicators.quote && resp.indicators.quote[0]) || {};
      out[r.symbol] = {
        closes: quote.close || [],
        timestamps: resp.timestamp || [],
        price: meta.regularMarketPrice,
        prev: isNum(meta.chartPreviousClose) ? meta.chartPreviousClose : meta.previousClose,
        currency: meta.currency,
        name: meta.shortName,
        period: meta.currentTradingPeriod && meta.currentTradingPeriod.regular,
      };
    });
  } else if (json && typeof json === "object") {
    Object.keys(json).forEach((key) => {
      const r = json[key];
      if (!r || !Array.isArray(r.close)) return;
      out[r.symbol || key] = {
        closes: r.close,
        timestamps: r.timestamp || [],
        prev: isNum(r.chartPreviousClose) ? r.chartPreviousClose : r.previousClose,
      };
    });
  }
  return out;
}

const isRateLimited = (txt) => /too many requests/i.test(String(txt || "").slice(0, 200));

function readCache() {
  try {
    return JSON.parse(window.localStorage.getItem(CACHE_KEY) || "{}") || {};
  } catch (e) {
    return {};
  }
}
function writeCache(c) {
  try {
    window.localStorage.setItem(CACHE_KEY, JSON.stringify(c));
  } catch (e) {
    /* storage unavailable: just skip caching */
  }
}

function chunks(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

// One symbol after another (only used when spark doesn't work at all).
function fetchSequential(syms, range, interval, rows) {
  return syms.reduce(
    (p, s) =>
      p.then((limited) => {
        if (limited) return true;
        return fetchText(chartUrl(s.symbol, range, interval)).then((txt) => {
          if (isRateLimited(txt)) return true;
          try {
            rows[s.symbol] = parseChart(JSON.parse(txt), s);
          } catch (e) {
            /* leave this symbol empty */
          }
          return false;
        });
      }),
    Promise.resolve(false)
  );
}

// Returns rows in the order of `symbols`; a failed symbol gets { error: true }.
// `maxAgeMs`: cached quotes younger than this are reused without a request.
export function fetchQuotes(symbols, range, interval, maxAgeMs) {
  const now = Date.now();
  const tag = (range || "1d") + "|" + (interval || "5m") + "|";
  const cache = readCache();
  cache.rows = cache.rows || {};
  const cached = (s) => cache.rows[tag + s.symbol];
  const stale = symbols.filter((s) => {
    const c = cached(s);
    return !c || now - c.at > (maxAgeMs || 60000) * 0.9;
  });

  const finish = () =>
    symbols.map((s) => {
      const c = cached(s);
      return c ? Object.assign({}, c.row, { name: s.name || c.row.name, sign: currencySign(s, null) || c.row.sign }) : { symbol: s.symbol, name: s.name || s.symbol, error: true };
    });

  if (!stale.length || (cache.blockedUntil && now < cache.blockedUntil)) return Promise.resolve(finish());

  const fresh = {};
  let limited = false;
  return Promise.all(
    chunks(stale, 20).map((group) =>
      fetchText(sparkUrl(group.map((s) => s.symbol), range, interval))
        .then((txt) => {
          if (isRateLimited(txt)) {
            limited = true;
            return;
          }
          const series = parseSpark(JSON.parse(txt));
          group.forEach((s) => {
            if (series[s.symbol]) {
              try {
                fresh[s.symbol] = makeRow(s, series[s.symbol], now);
              } catch (e) {
                /* missing data for this symbol */
              }
            }
          });
        })
        .catch(() => undefined)
    )
  )
    .then(() => {
      const missing = stale.filter((s) => !fresh[s.symbol]);
      if (limited || !missing.length) return limited;
      return fetchSequential(missing, range, interval, fresh);
    })
    .then((wasLimited) => {
      const latest = readCache(); // another widget may have written meanwhile
      latest.rows = latest.rows || {};
      Object.keys(fresh).forEach((sym) => {
        latest.rows[tag + sym] = { at: now, row: fresh[sym] };
      });
      if (wasLimited || limited) latest.blockedUntil = now + BACKOFF_MS;
      writeCache(latest);
      cache.rows = latest.rows;
      return finish();
    });
}

// For the UI: when the cached quotes were fetched, and whether Yahoo is blocking us.
export function marketStatus(symbols, range, interval) {
  const cache = readCache();
  const tag = (range || "1d") + "|" + (interval || "5m") + "|";
  const times = symbols.map((s) => cache.rows && cache.rows[tag + s.symbol]).filter(Boolean).map((c) => c.at);
  return {
    updatedAt: times.length ? Math.min.apply(null, times) : null,
    blocked: !!(cache.blockedUntil && Date.now() < cache.blockedUntil),
  };
}

export const priceDigits = (p) => (p >= 10000 ? 0 : p >= 10 ? 2 : p >= 1 ? 3 : 4);
