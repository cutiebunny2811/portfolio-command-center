import { createClient } from "npm:@supabase/supabase-js@2";
import { buildMassiveOptionTicker, latestOptionEodQuote, shouldRecordOptionEod } from "./option-eod.mjs";
import { chartCacheIsStale, hourlyBarsFromMinutes, mergeHourlyHistory, reconcileDailyBarsWithPrice } from "./chart-cache-policy.mjs";
import { makeWebullSignature } from "./webull-signature.mjs";
import { regularMarketSnapshot, regularSnapshotIsStale } from "./market-pulse-core.mjs";
import {
  chooseExpiry,
  expirationChoices,
  isStandardOptionContract,
  mergeOptionChain,
  nearestContracts,
  normalizeOptionContract,
  normalizeOptionSnapshot,
  optionContractQueryFilters,
  optionPortfolioMark,
} from "./option-chain-core.mjs";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-sync-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const jsonHeaders = { ...corsHeaders, "Content-Type": "application/json" };
const snapshotPath = "/market-data/stocks/snapshots/list";
const legacySnapshotPath = "/openapi/market-data/stock/snapshot";
const barsPath = "/market-data/stocks/bars/list";
const optionContractsPath = "/trading/instruments/options/contracts/list";
const optionSnapshotPath = "/market-data/options/snapshots/list";
const webullLogoCdn = "https://quotes-static.webullfintech.com/ticker-icon";
const refreshWindowMs = 15 * 60_000;
const optionEodRefreshWindowMs = 8 * 60 * 60_000;
const optionEodRequestLimit = 4;
const optionContractCacheWindowMs = 15 * 60_000;
const optionContractCache = new Map<string, { fetchedAt: number; spot: number; rows: Record<string, unknown>[] }>();
const optionContractPending = new Map<string, { spot: number; promise: Promise<OptionContract[]> }>();
const chartConfigs = {
  M1: { count: 800, cacheWindowMs: 2 * 60_000 },
  D: { count: 320, cacheWindowMs: 20 * 60 * 60_000 },
  M240: { count: 260, cacheWindowMs: 4 * 60 * 60_000 },
  M60: { count: 260, cacheWindowMs: 45 * 60_000 },
} as const;
const marketPulseBenchmarks = [
  { symbol: "SPY", displayName: "S&P 500 proxy" },
  { symbol: "QQQ", displayName: "Nasdaq-100 proxy" },
  { symbol: "DIA", displayName: "Dow Jones proxy" },
  { symbol: "IWM", displayName: "Russell 2000 proxy" },
  { symbol: "GLD", displayName: "Gold proxy" },
];
const marketPulseSectors = [
  { symbol: "XLK", displayName: "Technology" },
  { symbol: "XLC", displayName: "Communication Services" },
  { symbol: "XLY", displayName: "Consumer Discretionary" },
  { symbol: "XLP", displayName: "Consumer Staples" },
  { symbol: "XLE", displayName: "Energy" },
  { symbol: "XLF", displayName: "Financials" },
  { symbol: "XLV", displayName: "Health Care" },
  { symbol: "XLI", displayName: "Industrials" },
  { symbol: "XLB", displayName: "Materials" },
  { symbol: "XLRE", displayName: "Real Estate" },
  { symbol: "XLU", displayName: "Utilities" },
  { symbol: "XBI", displayName: "Biotech" },
  { symbol: "NLR", displayName: "Nuclear Energy" },
  { symbol: "SMH", displayName: "Semiconductors" },
  { symbol: "TAN", displayName: "Solar Energy" },
  { symbol: "IBIT", displayName: "Bitcoin" },
  { symbol: "IGV", displayName: "Software" },
  { symbol: "BUG", displayName: "Cybersecurity" },
  { symbol: "SPY", displayName: "S&P 500" },
  { symbol: "GLD", displayName: "Gold" },
];
const knownEtfSymbols = new Set([...marketPulseBenchmarks, ...marketPulseSectors].map((item) => item.symbol));

type Instrument = {
  id: string;
  symbol: string;
  asset_type: "stock" | "etf";
};

function stockCategory(instrument: Instrument): "US_STOCK" | "US_ETF" {
  return instrument.asset_type === "etf" || knownEtfSymbols.has(instrument.symbol.toUpperCase()) ? "US_ETF" : "US_STOCK";
}

type OptionInstrument = {
  id: string;
  symbol: string;
  asset_type: "option";
  underlying_symbol: string | null;
  option_type: "call" | "put";
  strike: number;
  expiry: string;
};

type PriceResult = {
  instrument: Instrument;
  price: number;
  marketTime: string;
  webullInstrumentId: string | null;
  logoUrl: string | null;
  dayBar?: ChartBar | null;
};

type OptionPriceResult = {
  instrument: OptionInstrument;
  ticker: string;
  price: number;
  marketTime: string;
};

type OptionContract = {
  instrument_id: string | null;
  symbol: string;
  underlying_symbol: string | null;
  expiry: string;
  option_type: "call" | "put";
  strike: number;
  multiplier: number;
  style: string | null;
  status: string | null;
};

async function fetchMassiveOptionEod(instrument: OptionInstrument, apiKey: string): Promise<OptionPriceResult> {
  const ticker = buildMassiveOptionTicker(instrument);
  const to = new Date();
  const from = new Date(to.getTime() - 21 * 24 * 60 * 60_000);
  const day = (value: Date) => value.toISOString().slice(0, 10);
  const url = new URL(`https://api.massive.com/v2/aggs/ticker/${encodeURIComponent(ticker)}/range/1/day/${day(from)}/${day(to)}`);
  url.searchParams.set("adjusted", "true");
  url.searchParams.set("sort", "desc");
  url.searchParams.set("limit", "21");
  url.searchParams.set("apiKey", apiKey);
  const response = await fetch(url, { headers: { Accept: "application/json" } });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = String(payload?.error || payload?.message || `HTTP ${response.status}`);
    throw new Error(`Massive ${ticker}: ${message}`);
  }
  const quote = latestOptionEodQuote(payload);
  if (!quote) throw new Error(`Massive ${ticker}: no recent EOD trade found`);
  return { instrument, ticker, ...quote };
}

type MarketPulseInstrument = Instrument & {
  instrumentId: string | null;
  displayName: string;
  isWatchlist: boolean;
  isBenchmark: boolean;
  isSector: boolean;
  sectorName: string | null;
};

type MarketPulseSnapshot = {
  instrument: MarketPulseInstrument;
  price: number;
  previousClose: number | null;
  changeValue: number | null;
  changePercent: number | null;
  volume: number | null;
  turnover: number | null;
  marketTime: string;
  webullInstrumentId: string | null;
  logoUrl: string | null;
};

type ChartBar = {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

type ChartTimespan = "M1" | "D" | "M60" | "M240";

function chartTimespan(value: unknown): ChartTimespan {
  const normalized = String(value || "D").trim().toUpperCase();
  if (normalized === "M1" || normalized === "1M") return "M1";
  if (normalized === "D" || normalized === "1D") return "D";
  if (normalized === "M60" || normalized === "1H") return "M60";
  if (normalized === "M240" || normalized === "4H") return "M240";
  throw new Error("Unsupported chart timespan");
}

function timestampUtc(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function marketValue(snapshot: Record<string, unknown>): { price: number; marketTime: string } | null {
  const nested = ["pre_market", "after_hours", "overnight"]
    .map((key) => snapshot[key])
    .filter((value): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value));
  const candidates = [snapshot, ...nested].map((value) => {
    const rawPrice = value.price ?? value.latest_price ?? value.last_price ?? value.close;
    const price = Number(rawPrice);
    const rawTime = value.last_trade_time ?? value.timestamp ?? value.time;
    const numericTime = Number(rawTime);
    const parsedTime = Number.isFinite(numericTime)
      ? new Date(numericTime < 10_000_000_000 ? numericTime * 1000 : numericTime)
      : new Date(String(rawTime || ""));
    return { price, time: parsedTime.getTime() };
  }).filter((value) => Number.isFinite(value.price) && value.price > 0);
  if (!candidates.length) return null;
  candidates.sort((a, b) => (Number.isFinite(b.time) ? b.time : 0) - (Number.isFinite(a.time) ? a.time : 0));
  const chosen = candidates[0];
  return {
    price: chosen.price,
    marketTime: new Date(Number.isFinite(chosen.time) ? chosen.time : Date.now()).toISOString(),
  };
}

function payloadRows(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) return payload.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
  if (!payload || typeof payload !== "object") return [];
  const object = payload as Record<string, unknown>;
  if (Array.isArray(object.data)) return payloadRows(object.data);
  if (object.data && typeof object.data === "object") return [object.data as Record<string, unknown>];
  return [object];
}

function historicalBarRows(payload: unknown): Record<string, unknown>[] {
  const visited = new Set<object>();
  function walk(value: unknown): Record<string, unknown>[] {
    if (!value || typeof value !== "object") return [];
    if (visited.has(value as object)) return [];
    visited.add(value as object);
    if (Array.isArray(value)) {
      const objects = value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item));
      if (objects.some((item) => item.open != null && item.high != null && item.low != null && item.close != null)) return objects;
      for (const item of value) {
        const found = walk(item);
        if (found.length) return found;
      }
      return [];
    }
    const object = value as Record<string, unknown>;
    if (object.open != null && object.high != null && object.low != null && object.close != null) return [object];
    const preferred = ["bars", "data", "items", "list", "results", "records"];
    for (const key of preferred) {
      if (!(key in object)) continue;
      const found = walk(object[key]);
      if (found.length) return found;
    }
    for (const nested of Object.values(object)) {
      const found = walk(nested);
      if (found.length) return found;
    }
    return [];
  }
  return walk(payload);
}

async function signedGet(
  path: string,
  query: Record<string, string>,
  appKey: string,
  appSecret: string,
  host: string,
  accessToken?: string,
  apiVersion = "v3",
): Promise<{ response: Response; payload: unknown }> {
  const timestamp = timestampUtc();
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const signature = makeWebullSignature({ path, query, appKey, appSecret, host, timestamp, nonce });
  const headers: Record<string, string> = {
    "x-app-key": appKey,
    "x-timestamp": timestamp,
    "x-signature": signature,
    "x-signature-algorithm": "HMAC-SHA1",
    "x-signature-version": "1.0",
    "x-signature-nonce": nonce,
    "x-version": apiVersion,
  };
  if (accessToken) headers["x-access-token"] = accessToken;
  const url = new URL(`https://${host}${path}`);
  Object.entries(query).forEach(([key, value]) => url.searchParams.set(key, value));
  const response = await fetch(url, { headers });
  const payload = await response.json().catch(() => null);
  return { response, payload };
}

async function signedPost(
  path: string,
  body: Record<string, unknown>,
  appKey: string,
  appSecret: string,
  host: string,
  accessToken?: string,
): Promise<{ response: Response; payload: unknown }> {
  const timestamp = timestampUtc();
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const bodyString = JSON.stringify(body);
  const signature = makeWebullSignature({ path, body: bodyString, appKey, appSecret, host, timestamp, nonce });
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "x-app-key": appKey,
    "x-timestamp": timestamp,
    "x-signature": signature,
    "x-signature-algorithm": "HMAC-SHA1",
    "x-signature-version": "1.0",
    "x-signature-nonce": nonce,
    "x-version": "v3",
  };
  if (accessToken) headers["x-access-token"] = accessToken;
  const response = await fetch(`https://${host}${path}`, { method: "POST", headers, body: bodyString });
  const payload = await response.json().catch(() => null);
  return { response, payload };
}

async function fetchStockSnapshots(
  query: Record<string, string>,
  appKey: string,
  appSecret: string,
  host: string,
  accessToken?: string,
): Promise<{ response: Response; payload: unknown; endpoint: "current" | "legacy" }> {
  const current = await signedGet(snapshotPath, query, appKey, appSecret, host, accessToken, "v3");
  if (current.response.ok) return { ...current, endpoint: "current" };
  const legacy = await signedGet(legacySnapshotPath, query, appKey, appSecret, host, accessToken, "v2");
  return { ...legacy, endpoint: "legacy" };
}

function regularSnapshotDayBar(snapshot: Record<string, unknown>): ChartBar | null {
  const open = finiteNumber(snapshot.open);
  const high = finiteNumber(snapshot.high);
  const low = finiteNumber(snapshot.low);
  const close = finiteNumber(snapshot.price ?? snapshot.latest_price ?? snapshot.last_price ?? snapshot.close);
  const volume = finiteNumber(snapshot.volume) ?? 0;
  const rawTime = snapshot.last_trade_time ?? snapshot.timestamp ?? snapshot.time;
  const numericTime = Number(rawTime);
  const parsedTime = Number.isFinite(numericTime)
    ? new Date(numericTime < 10_000_000_000 ? numericTime * 1000 : numericTime)
    : new Date(String(rawTime || ""));
  if (![open, high, low, close].every((value) => value != null && value > 0)
    || !Number.isFinite(parsedTime.getTime())
    || high! < Math.max(open!, close!)
    || low! > Math.min(open!, close!)) return null;
  return {
    time: parsedTime.toISOString(),
    open: open!,
    high: high!,
    low: low!,
    close: close!,
    volume: volume > 0 ? volume : 0,
  };
}

function nestedRows(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) {
    return payload.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object" && !Array.isArray(row));
  }
  if (!payload || typeof payload !== "object") return [];
  const object = payload as Record<string, unknown>;
  for (const key of ["data", "items", "list", "results", "records", "contracts"]) {
    const rows = nestedRows(object[key]);
    if (rows.length) return rows;
  }
  return Object.keys(object).some((key) => ["symbol", "option_symbol", "instrument_id"].includes(key)) ? [object] : [];
}

function webullCredentials() {
  const appKey = Deno.env.get("WEBULL_APP_KEY")?.trim();
  const appSecret = Deno.env.get("WEBULL_APP_SECRET")?.trim();
  const region = Deno.env.get("WEBULL_REGION")?.trim().toLowerCase() || "th";
  const host = Deno.env.get("WEBULL_API_HOST")?.trim() || (region === "th" ? "api.webull.co.th" : "api.webull.com");
  const accessToken = Deno.env.get("WEBULL_ACCESS_TOKEN")?.trim();
  if (!appKey || !appSecret) throw new Error("Webull secrets are not configured");
  return { appKey, appSecret, host, accessToken };
}

async function fetchOptionContractRows(underlying: string, type: "call" | "put", spot: number, force = false): Promise<OptionContract[]> {
  const key = `${underlying}:${type}`;
  const nearCachedSpot = (previous: number) => Math.abs(spot - previous) <= Math.max(spot * 0.005, 0.5);
  const cached = optionContractCache.get(key);
  if (!force && cached && nearCachedSpot(cached.spot) && Date.now() - cached.fetchedAt < optionContractCacheWindowMs) {
    return cached.rows.map(normalizeOptionContract).filter((item): item is OptionContract => Boolean(item) && item.option_type === type);
  }
  const pending = optionContractPending.get(key);
  if (!force && pending && nearCachedSpot(pending.spot)) return pending.promise;

  const promise = (async () => {
    const { appKey, appSecret, host, accessToken } = webullCredentials();
    const collected: Record<string, unknown>[] = [];
    const filters = optionContractQueryFilters(type, spot);
    let paginationKey = "";
    let useFilters = true;
    for (let page = 0; page < 8; page += 1) {
      const query: Record<string, string> = {
        category: "US_OPTION",
        underlying_symbols: underlying,
        status: "LISTING",
        ...(useFilters ? filters : {}),
      };
      if (paginationKey) query.pagination_key = paginationKey;
      let { response, payload } = await signedGet(optionContractsPath, query, appKey, appSecret, host, accessToken);
      // Some regional gateways do not support optional filters. Fall back to the prior query.
      if (page === 0 && ([400, 404, 417].includes(response.status) || response.ok && !nestedRows(payload).length)) {
        useFilters = false;
        ({ response, payload } = await signedGet(optionContractsPath, {
          category: "US_OPTION", underlying_symbols: underlying,
        }, appKey, appSecret, host, accessToken));
      }
      if (!response.ok) {
        const detail = payload && typeof payload === "object" ? JSON.stringify(payload).slice(0, 600) : `HTTP ${response.status}`;
        throw new Error(`Webull option contracts failed: ${detail}`);
      }
      const rows = nestedRows(payload);
      collected.push(...rows);
      const nextKey = payload && typeof payload === "object" && !Array.isArray(payload)
        ? String((payload as Record<string, unknown>).pagination_key || "") : "";
      if (!nextKey || nextKey === paginationKey || !rows.length) break;
      paginationKey = nextKey;
    }
    optionContractCache.set(key, { fetchedAt: Date.now(), spot, rows: collected });
    return collected.map(normalizeOptionContract).filter((item): item is OptionContract => Boolean(item) && item.option_type === type);
  })();
  optionContractPending.set(key, { spot, promise });
  try { return await promise; }
  finally { if (optionContractPending.get(key)?.promise === promise) optionContractPending.delete(key); }
}

async function fetchOptionSnapshots(symbols: string[]) {
  if (!symbols.length) return [];
  const { appKey, appSecret, host, accessToken } = webullCredentials();
  const { response, payload } = await signedGet(optionSnapshotPath, {
    symbols: symbols.slice(0, 20).join(","),
    category: "US_OPTION",
  }, appKey, appSecret, host, accessToken);
  if (!response.ok) {
    const detail = payload && typeof payload === "object" ? JSON.stringify(payload).slice(0, 600) : `HTTP ${response.status}`;
    throw new Error(`Webull OPRA snapshot failed: ${detail}`);
  }
  return nestedRows(payload).map(normalizeOptionSnapshot).filter(Boolean);
}

function webullIdentity(row: Record<string, unknown> | null | undefined): {
  webullInstrumentId: string | null;
  logoUrl: string | null;
} {
  const webullInstrumentId = String(row?.instrument_id ?? row?.ticker_id ?? "").trim();
  if (!/^\d+$/.test(webullInstrumentId)) return { webullInstrumentId: null, logoUrl: null };
  return {
    webullInstrumentId,
    logoUrl: `${webullLogoCdn}/${webullInstrumentId}.png`,
  };
}

function finiteNumber(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function chunksOf<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size));
  return chunks;
}

async function fetchMarketPulseBatchOnce(instruments: MarketPulseInstrument[]): Promise<MarketPulseSnapshot[]> {
  if (!instruments.length) return [];
  const category = instruments[0].asset_type === "etf" ? "US_ETF" : "US_STOCK";
  if (instruments.some((item) => (item.asset_type === "etf" ? "US_ETF" : "US_STOCK") !== category)) {
    throw new Error("Market pulse snapshot batches must share one asset category");
  }
  const appKey = Deno.env.get("WEBULL_APP_KEY")?.trim();
  const appSecret = Deno.env.get("WEBULL_APP_SECRET")?.trim();
  const region = Deno.env.get("WEBULL_REGION")?.trim().toLowerCase() || "th";
  const host = Deno.env.get("WEBULL_API_HOST")?.trim() || (region === "th" ? "api.webull.co.th" : "api.webull.com");
  const accessToken = Deno.env.get("WEBULL_ACCESS_TOKEN")?.trim();
  if (!appKey || !appSecret) throw new Error("Webull secrets are not configured");

  const query = {
    symbols: instruments.map((item) => item.symbol.trim().toUpperCase()).join(","),
    category,
    extend_hour_required: "false",
    overnight_required: "false",
  };
  const { response, payload } = await fetchStockSnapshots(query, appKey, appSecret, host, accessToken);
  if (!response.ok) {
    const detail = payload && typeof payload === "object" ? JSON.stringify(payload).slice(0, 600) : `HTTP ${response.status}`;
    throw new Error(`Webull market pulse snapshot failed: ${detail}`);
  }

  const bySymbol = new Map(instruments.map((item) => [item.symbol.toUpperCase(), item]));
  const snapshots = payloadRows(payload).flatMap((row): MarketPulseSnapshot[] => {
    const symbol = String(row.symbol || "").trim().toUpperCase();
    const instrument = bySymbol.get(symbol);
    const value = regularMarketSnapshot(row);
    if (!instrument || !value) return [];
    const identity = webullIdentity(row);
    return [{
      instrument,
      price: value.price,
      previousClose: value.previousClose,
      changeValue: value.changeValue,
      changePercent: value.changePercent,
      volume: value.volume,
      turnover: value.turnover,
      marketTime: value.marketTime,
      ...identity,
    }];
  });
  const stale = snapshots.filter((item) => regularSnapshotIsStale(item.marketTime));
  if (!stale.length) return snapshots;
  const repairs = await mapLimit(stale, 4, (item) =>
    fetchMarketPulseFromBars(item.instrument, appKey, appSecret, host, accessToken)
  );
  const repaired = new Map<string, MarketPulseSnapshot>();
  repairs.forEach((result, index) => {
    if (result.status === "fulfilled") repaired.set(stale[index].instrument.symbol, result.value);
    else console.warn("Market Pulse stale quote repair failed", {
      symbol: stale[index].instrument.symbol,
      message: result.reason instanceof Error ? result.reason.message : String(result.reason),
    });
  });
  return snapshots.flatMap((item) => {
    if (!regularSnapshotIsStale(item.marketTime)) return [item];
    const replacement = repaired.get(item.instrument.symbol);
    return replacement ? [replacement] : [];
  });
}

async function fetchMarketPulseBatch(instruments: MarketPulseInstrument[]): Promise<MarketPulseSnapshot[]> {
  try {
    return await fetchMarketPulseBatchOnce(instruments);
  } catch (error) {
    if (instruments.length <= 1) {
      console.warn("Market Pulse symbol refresh failed", {
        symbol: instruments[0]?.symbol || "unknown",
        message: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
    const middle = Math.ceil(instruments.length / 2);
    const [left, right] = await Promise.all([
      fetchMarketPulseBatch(instruments.slice(0, middle)),
      fetchMarketPulseBatch(instruments.slice(middle)),
    ]);
    return [...left, ...right];
  }
}

function returnFromClose(currentPrice: number, close: number | undefined): number | null {
  return close && close > 0 ? (currentPrice / close - 1) * 100 : null;
}

function sectorReturnSet(bars: ChartBar[], currentPrice: number) {
  const sorted = [...bars].sort((a, b) => a.time.localeCompare(b.time));
  const lastIndex = sorted.length - 1;
  const closeAt = (sessionsBack: number) => sorted[Math.max(lastIndex - sessionsBack, 0)]?.close;
  const latestDate = new Date(sorted[lastIndex]?.time || Date.now());
  const yearStart = Date.UTC(latestDate.getUTCFullYear(), 0, 1);
  const priorYearBar = [...sorted].reverse().find((bar) => new Date(bar.time).getTime() < yearStart);
  return {
    return_1w: returnFromClose(currentPrice, closeAt(5)),
    return_1m: returnFromClose(currentPrice, closeAt(21)),
    return_3m: returnFromClose(currentPrice, closeAt(63)),
    return_6m: returnFromClose(currentPrice, closeAt(126)),
    return_ytd: returnFromClose(currentPrice, priorYearBar?.close ?? sorted[0]?.close),
  };
}

async function fetchLatestRegularClose(
  instrument: Instrument,
  appKey: string,
  appSecret: string,
  host: string,
  accessToken?: string,
): Promise<PriceResult> {
  const body = {
    symbols: [instrument.symbol.trim().toUpperCase()],
    category: stockCategory(instrument),
    timespan: "D",
    count: 5,
    real_time_required: false,
  };
  const { response, payload } = await signedPost(barsPath, body, appKey, appSecret, host, accessToken);
  if (!response.ok) {
    const detail = payload && typeof payload === "object" ? JSON.stringify(payload).slice(0, 300) : `HTTP ${response.status}`;
    throw new Error(`${instrument.symbol}: historical close fallback failed: ${detail}`);
  }
  const bars = historicalBarRows(payload).map((bar): ChartBar | null => {
    const open = Number(bar.open);
    const high = Number(bar.high);
    const low = Number(bar.low);
    const close = Number(bar.close);
    const volume = Number(bar.volume ?? bar.vol ?? 0);
    const rawTime = bar.time ?? bar.timestamp;
    const numericTime = Number(rawTime);
    const time = Number.isFinite(numericTime)
      ? new Date(numericTime < 10_000_000_000 ? numericTime * 1000 : numericTime)
      : new Date(String(rawTime || ""));
    if (![open, high, low, close].every((value) => Number.isFinite(value) && value > 0) || !Number.isFinite(time.getTime())) return null;
    return { time: time.toISOString(), open, high, low, close, volume: Number.isFinite(volume) && volume > 0 ? volume : 0 };
  }).filter((bar): bar is ChartBar => Boolean(bar));
  bars.sort((a, b) => b.time.localeCompare(a.time));
  if (!bars.length) throw new Error(`${instrument.symbol}: historical close fallback returned no usable bars`);
  return {
    instrument,
    price: bars[0].close,
    marketTime: bars[0].time,
    webullInstrumentId: null,
    logoUrl: null,
    dayBar: bars[0],
  };
}

async function fetchMarketPulseFromBars(
  instrument: MarketPulseInstrument,
  appKey: string,
  appSecret: string,
  host: string,
  accessToken?: string,
): Promise<MarketPulseSnapshot> {
  const body = {
    symbols: [instrument.symbol.trim().toUpperCase()],
    category: instrument.asset_type === "etf" ? "US_ETF" : "US_STOCK",
    timespan: "D",
    count: 5,
    real_time_required: true,
  };
  const { response, payload } = await signedPost(barsPath, body, appKey, appSecret, host, accessToken);
  if (!response.ok) {
    const detail = payload && typeof payload === "object" ? JSON.stringify(payload).slice(0, 300) : `HTTP ${response.status}`;
    throw new Error(`${instrument.symbol}: stale snapshot and live-bar repair failed: ${detail}`);
  }
  const bars = historicalBarRows(payload).map((bar) => {
    const close = finiteNumber(bar.close);
    const rawTime = bar.time ?? bar.timestamp ?? bar.date;
    const numericTime = Number(rawTime);
    const parsed = Number.isFinite(numericTime)
      ? new Date(numericTime < 10_000_000_000 ? numericTime * 1000 : numericTime)
      : new Date(String(rawTime || ""));
    return close && close > 0 && Number.isFinite(parsed.getTime())
      ? { close, time: parsed.toISOString(), volume: finiteNumber(bar.volume ?? bar.vol) }
      : null;
  }).filter((bar): bar is { close: number; time: string; volume: number | null } => Boolean(bar));
  bars.sort((a, b) => b.time.localeCompare(a.time));
  if (!bars.length) throw new Error(`${instrument.symbol}: stale snapshot and live-bar repair returned no bars`);
  const price = bars[0].close;
  const previousClose = bars[1]?.close ?? null;
  return {
    instrument,
    price,
    previousClose,
    changeValue: previousClose ? price - previousClose : null,
    changePercent: previousClose ? (price / previousClose - 1) * 100 : null,
    volume: bars[0].volume,
    turnover: null,
    marketTime: bars[0].time,
    webullInstrumentId: null,
    logoUrl: null,
  };
}

async function fetchHistoricalBars(instrument: Instrument, count: number, timespan: ChartTimespan = "D", regularOnly = false): Promise<ChartBar[]> {
  const appKey = Deno.env.get("WEBULL_APP_KEY")?.trim();
  const appSecret = Deno.env.get("WEBULL_APP_SECRET")?.trim();
  const region = Deno.env.get("WEBULL_REGION")?.trim().toLowerCase() || "th";
  const host = Deno.env.get("WEBULL_API_HOST")?.trim() || (region === "th" ? "api.webull.co.th" : "api.webull.com");
  const accessToken = Deno.env.get("WEBULL_ACCESS_TOKEN")?.trim();
  if (!appKey || !appSecret) throw new Error("Webull secrets are not configured");

  const body = {
    symbols: [instrument.symbol.trim().toUpperCase()],
    category: stockCategory(instrument),
    timespan,
    count: Math.min(Math.max(Math.trunc(count), 10), timespan === "M1" ? 1650 : 800),
    real_time_required: timespan === "M60" || timespan === "M240",
    ...(regularOnly ? { trading_sessions: "RTH" } : {}),
  };
  const { response, payload } = await signedPost(barsPath, body, appKey, appSecret, host, accessToken);
  if (!response.ok) {
    if (timespan === "M60" && response.status === 404) {
      const minuteBars = await fetchHistoricalBars(instrument, 1650, "M1", true);
      const hourly = hourlyBarsFromMinutes(minuteBars);
      if (hourly.length) return hourly;
    }
    const detail = payload && typeof payload === "object" ? JSON.stringify(payload).slice(0, 300) : `HTTP ${response.status}`;
    throw new Error(`${instrument.symbol}: Webull bars failed: ${detail}`);
  }

  const bars = historicalBarRows(payload).map((bar): ChartBar | null => {
    const open = Number(bar.open);
    const high = Number(bar.high);
    const low = Number(bar.low);
    const close = Number(bar.close);
    const volume = Number(bar.volume ?? bar.vol ?? 0);
    const rawTime = bar.time ?? bar.timestamp ?? bar.date;
    const numericTime = Number(rawTime);
    const parsed = Number.isFinite(numericTime)
      ? new Date(numericTime < 10_000_000_000 ? numericTime * 1000 : numericTime)
      : new Date(String(rawTime || ""));
    if (![open, high, low, close].every((value) => Number.isFinite(value) && value > 0) || !Number.isFinite(parsed.getTime())) return null;
    return {
      time: parsed.toISOString(),
      open,
      high,
      low,
      close,
      volume: Number.isFinite(volume) && volume > 0 ? volume : 0,
    };
  }).filter((bar): bar is ChartBar => Boolean(bar));
  bars.sort((a, b) => a.time.localeCompare(b.time));
  if (!bars.length) {
    const preview = JSON.stringify(payload).slice(0, 1200);
    throw new Error(`${instrument.symbol}: Webull returned no usable ${timespan} bars: ${preview}`);
  }
  return bars;
}

async function fetchSnapshot(instrument: Instrument): Promise<PriceResult> {
  const appKey = Deno.env.get("WEBULL_APP_KEY")?.trim();
  const appSecret = Deno.env.get("WEBULL_APP_SECRET")?.trim();
  const region = Deno.env.get("WEBULL_REGION")?.trim().toLowerCase() || "th";
  const host = Deno.env.get("WEBULL_API_HOST")?.trim() || (region === "th" ? "api.webull.co.th" : "api.webull.com");
  const accessToken = Deno.env.get("WEBULL_ACCESS_TOKEN")?.trim();
  if (!appKey || !appSecret) throw new Error("Webull secrets are not configured");

  const query = {
    symbols: instrument.symbol.trim().toUpperCase(),
    category: stockCategory(instrument),
    // Regular-session data is available on the standard market-data entitlement.
    // Requesting either extended or overnight quotes can make the entire snapshot
    // fail outside regular hours when the Webull account has no matching add-on.
    extend_hour_required: "false",
    overnight_required: "false",
  };
  const { response, payload } = await fetchStockSnapshots(query, appKey, appSecret, host, accessToken);
  if (!response.ok) {
    const detail = payload && typeof payload === "object"
      ? JSON.stringify(payload).slice(0, 300)
      : `HTTP ${response.status}`;
    if (/night trading permissions/i.test(detail)) {
      return fetchLatestRegularClose(instrument, appKey, appSecret, host, accessToken);
    }
    throw new Error(`${instrument.symbol}: ${detail}`);
  }
  const rows = payloadRows(payload);
  const row = rows.find((item) => String(item.symbol || "").toUpperCase() === instrument.symbol.toUpperCase()) || rows[0];
  const value = row ? marketValue(row) : null;
  if (!value) throw new Error(`${instrument.symbol}: snapshot did not contain a usable price`);
  return { instrument, ...value, ...webullIdentity(row), dayBar: regularSnapshotDayBar(row) };
}

async function syncInstrumentLogos(
  supabase: any,
  items: Array<{ instrumentId: string | null; webullInstrumentId: string | null; logoUrl: string | null }>,
): Promise<string | null> {
  const logos = items.flatMap((item) =>
    item.instrumentId && item.webullInstrumentId && item.logoUrl
      ? [{
          instrument_id: item.instrumentId,
          webull_instrument_id: item.webullInstrumentId,
          logo_url: item.logoUrl,
        }]
      : []
  );
  if (!logos.length) return null;
  const unique = [...new Map(logos.map((item) => [item.instrument_id, item])).values()];
  const { error } = await supabase.rpc("api_set_instrument_logos", { p_items: unique });
  return error?.message || null;
}

async function mapLimit<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const index = cursor++;
      try {
        results[index] = { status: "fulfilled", value: await work(items[index]) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: jsonHeaders });

  try {
    const body = await request.json().catch(() => ({}));
    const action = String(body?.action || "");
    const authorization = request.headers.get("Authorization") || "";
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const priceSyncSecret = Deno.env.get("PRICE_SYNC_SECRET")?.trim() || "";
    const suppliedSyncSecret = request.headers.get("x-sync-secret")?.trim() || "";
    const scheduledPortfolioRefresh = action === "portfolio_prices"
      && Boolean(priceSyncSecret && suppliedSyncSecret === priceSyncSecret);
    if (!authorization && !scheduledPortfolioRefresh) {
      return new Response(JSON.stringify({ error: "Authentication required" }), { status: 401, headers: jsonHeaders });
    }
    const supabase = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: authorization ? { Authorization: authorization } : {} },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const admin = createClient(supabaseUrl, supabaseServiceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const bearer = authorization.replace(/^Bearer\s+/i, "").trim();
    const internalUserId = scheduledPortfolioRefresh
      || (["chart", "option_chain"].includes(action) && bearer === supabaseServiceRoleKey)
      ? String(body?.user_id || "").trim()
      : "";
    let authenticatedUserId = internalUserId;
    if (internalUserId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(internalUserId)) {
      return new Response(JSON.stringify({ error: "Invalid internal user" }), { status: 400, headers: jsonHeaders });
    }
    if (!authenticatedUserId) {
      const { data: authData, error: authError } = await supabase.auth.getUser();
      if (authError || !authData.user) return new Response(JSON.stringify({ error: "Invalid session" }), { status: 401, headers: jsonHeaders });
      authenticatedUserId = authData.user.id;
    }

    if (body?.action === "option_chain") {
      const ownerUserId = Deno.env.get("OPTIONS_OPRA_OWNER_USER_ID")?.trim()
        || Deno.env.get("OPTIONS_EOD_OWNER_USER_ID")?.trim()
        || "";
      if (!ownerUserId || authenticatedUserId !== ownerUserId) {
        return new Response(JSON.stringify({
          error: "Live OPRA access is limited to the market-data subscription owner.",
          code: "OPRA_OWNER_ONLY",
        }), { status: 403, headers: jsonHeaders });
      }
      const symbol = String(body?.symbol || "").trim().toUpperCase();
      if (!/^[A-Z][A-Z0-9.-]{0,9}$/.test(symbol)) {
        return new Response(JSON.stringify({ error: "Enter a valid US underlying symbol." }), { status: 400, headers: jsonHeaders });
      }
      const requestedType = String(body?.option_type || "call").trim().toLowerCase();
      const type = requestedType === "put" ? "put" : "call";
      const requestedExpiry = String(body?.expiry || "").trim();
      const force = body?.force === true;
      const marketInstrument: MarketPulseInstrument = {
        id: `option-underlying-${symbol}`,
        instrumentId: null,
        symbol,
        displayName: symbol,
        asset_type: knownEtfSymbols.has(symbol) ? "etf" : "stock",
        isWatchlist: false,
        isBenchmark: false,
        isSector: false,
        sectorName: null,
      };
      let [underlyingSnapshot] = await fetchMarketPulseBatch([marketInstrument]);
      if (!underlyingSnapshot?.price) {
        [underlyingSnapshot] = await fetchMarketPulseBatch([{
          ...marketInstrument,
          asset_type: marketInstrument.asset_type === "etf" ? "stock" : "etf",
        }]);
      }
      if (!underlyingSnapshot?.price) throw new Error(`${symbol}: Webull returned no usable underlying quote`);
      const contracts = (await fetchOptionContractRows(symbol, type, underlyingSnapshot.price, force))
        .filter((contract) => isStandardOptionContract(contract, symbol));
      const expiries = expirationChoices(contracts);
      const expiry = chooseExpiry(expiries, requestedExpiry);
      if (!expiry) {
        return new Response(JSON.stringify({ error: `${symbol}: no listed option expirations were returned by Webull` }), { status: 404, headers: jsonHeaders });
      }
      const selectedContracts = nearestContracts(contracts, {
        expiry,
        optionType: type,
        spot: underlyingSnapshot.price,
        limit: 20,
      });
      if (!selectedContracts.length) {
        return new Response(JSON.stringify({ error: `${symbol}: no ${type} contracts were returned for ${expiry}` }), { status: 404, headers: jsonHeaders });
      }
      const snapshots = await fetchOptionSnapshots(selectedContracts.map((item: OptionContract) => item.symbol));
      const chain = mergeOptionChain(selectedContracts, snapshots);
      return new Response(JSON.stringify({
        source: "webull_opra",
        quote_mode: "REAL-TIME OPRA",
        owner_access: true,
        symbol,
        option_type: type,
        expiry,
        expiries,
        underlying: {
          price: underlyingSnapshot.price,
          previous_close: underlyingSnapshot.previousClose,
          change_value: underlyingSnapshot.changeValue,
          change_percent: underlyingSnapshot.changePercent,
          market_time: underlyingSnapshot.marketTime,
        },
        contracts: chain,
        fetched_at: new Date().toISOString(),
      }), { headers: jsonHeaders });
    }

    if (body?.action === "market_pulse") {
      const force = body?.force === true;
      const { data: watchlistRows, error: watchlistError } = await supabase
        .from("watchlist_items")
        .select("instrument_id,instruments!inner(id,symbol,display_name,asset_type)");
      if (watchlistError) throw watchlistError;

      const universe = new Map<string, MarketPulseInstrument>();
      const addToUniverse = (item: MarketPulseInstrument) => {
        const symbol = item.symbol.trim().toUpperCase();
        const current = universe.get(symbol);
        universe.set(symbol, current ? {
          ...current,
          id: current.instrumentId ? current.id : item.id,
          instrumentId: current.instrumentId || item.instrumentId,
          displayName: current.instrumentId ? current.displayName : item.displayName,
          isWatchlist: current.isWatchlist || item.isWatchlist,
          isBenchmark: current.isBenchmark || item.isBenchmark,
          isSector: current.isSector || item.isSector,
          sectorName: current.sectorName || item.sectorName,
        } : { ...item, symbol });
      };

      for (const row of watchlistRows || []) {
        const relation = Array.isArray(row.instruments) ? row.instruments[0] : row.instruments;
        if (!relation || !["stock", "etf"].includes(String(relation.asset_type).toLowerCase())) continue;
        addToUniverse({
          id: String(relation.id),
          instrumentId: String(row.instrument_id),
          symbol: String(relation.symbol),
          displayName: String(relation.display_name || relation.symbol),
          asset_type: String(relation.asset_type).toLowerCase() as "stock" | "etf",
          isWatchlist: true,
          isBenchmark: false,
          isSector: false,
          sectorName: null,
        });
      }
      for (const item of marketPulseBenchmarks) {
        addToUniverse({
          id: `market-${item.symbol}`,
          instrumentId: null,
          symbol: item.symbol,
          displayName: item.displayName,
          asset_type: "etf",
          isWatchlist: false,
          isBenchmark: true,
          isSector: false,
          sectorName: null,
        });
      }
      for (const item of marketPulseSectors) {
        addToUniverse({
          id: `market-${item.symbol}`,
          instrumentId: null,
          symbol: item.symbol,
          displayName: item.displayName,
          asset_type: "etf",
          isWatchlist: false,
          isBenchmark: false,
          isSector: true,
          sectorName: item.displayName,
        });
      }

      const desired = [...universe.values()];
      const { data: cachedRows, error: cacheError } = await supabase
        .from("market_pulse_latest")
        .select("*")
        .eq("user_id", authenticatedUserId);
      if (cacheError) throw cacheError;
      const cachedBySymbol = new Map((cachedRows || []).map((row) => [String(row.symbol).toUpperCase(), row]));
      const snapshotCutoff = Date.now() - refreshWindowMs;
      const pending = desired.filter((item) => {
        const cached = cachedBySymbol.get(item.symbol);
        return force || !cached || new Date(cached.fetched_at).getTime() < snapshotCutoff;
      });

      const batches = (["stock", "etf"] as const).flatMap((assetType) =>
        chunksOf(pending.filter((item) => item.asset_type === assetType), 100)
      );
      const batchResults = await mapLimit(batches, 3, fetchMarketPulseBatch);
      const snapshots = batchResults.flatMap((result) => result.status === "fulfilled" ? result.value : []);
      const failures = batchResults.flatMap((result, index) => result.status === "rejected"
        ? [{ symbols: batches[index].map((item) => item.symbol).join(","), message: result.reason instanceof Error ? result.reason.message : String(result.reason) }]
        : []);
      const snapshotBySymbol = new Map(snapshots.map((item) => [item.instrument.symbol, item]));
      const missingSymbols = pending.filter((item) => !snapshotBySymbol.has(item.symbol)).map((item) => item.symbol);
      if (missingSymbols.length) failures.push({
        symbols: missingSymbols.join(","),
        message: "Webull returned a stale regular-session quote and no current live bar was available",
      });
      if (missingSymbols.length) {
        const { error: staleCacheError } = await supabase
          .from("market_pulse_latest")
          .delete()
          .eq("user_id", authenticatedUserId)
          .in("symbol", missingSymbols);
        if (staleCacheError) throw staleCacheError;
      }
      const logoFailure = await syncInstrumentLogos(supabase, snapshots.map((snapshot) => ({
        instrumentId: snapshot.instrument.instrumentId,
        webullInstrumentId: snapshot.webullInstrumentId,
        logoUrl: snapshot.logoUrl,
      })));
      if (logoFailure) failures.push({ symbols: "logos", message: logoFailure });

      const sectorCutoff = Date.now() - 60 * 60_000;
      const sectorPending = desired.filter((item) => {
        if (!item.isSector) return false;
        const cached = cachedBySymbol.get(item.symbol);
        return force || !cached?.sector_bars_at || new Date(cached.sector_bars_at).getTime() < sectorCutoff;
      });
      const sectorResults = await mapLimit(sectorPending, 4, async (instrument) => {
        const bars = await fetchHistoricalBars(instrument, 280, "D");
        const price = snapshotBySymbol.get(instrument.symbol)?.price
          ?? Number(cachedBySymbol.get(instrument.symbol)?.price)
          ?? bars[bars.length - 1]?.close;
        return { symbol: instrument.symbol, returns: sectorReturnSet(bars, price) };
      });
      const sectorReturns = new Map(sectorResults.flatMap((result) =>
        result.status === "fulfilled" ? [[result.value.symbol, result.value.returns] as const] : []
      ));
      sectorResults.forEach((result, index) => {
        if (result.status === "rejected") failures.push({
          symbols: sectorPending[index].symbol,
          message: result.reason instanceof Error ? result.reason.message : String(result.reason),
        });
      });

      const now = new Date().toISOString();
      const upserts = desired.flatMap((instrument) => {
        const snapshot = snapshotBySymbol.get(instrument.symbol);
        const cached = cachedBySymbol.get(instrument.symbol);
        const price = snapshot?.price ?? Number(cached?.price);
        if (!Number.isFinite(price) || price <= 0) return [];
        const returns = sectorReturns.get(instrument.symbol);
        return [{
          user_id: authenticatedUserId,
          instrument_id: instrument.instrumentId,
          symbol: instrument.symbol,
          display_name: instrument.displayName,
          asset_type: instrument.asset_type,
          is_watchlist: instrument.isWatchlist,
          is_benchmark: instrument.isBenchmark,
          is_sector: instrument.isSector,
          sector_name: instrument.sectorName,
          price,
          previous_close: snapshot?.previousClose ?? cached?.previous_close ?? null,
          change_value: snapshot?.changeValue ?? cached?.change_value ?? null,
          change_percent: snapshot?.changePercent ?? cached?.change_percent ?? null,
          volume: snapshot?.volume ?? cached?.volume ?? null,
          turnover: snapshot?.turnover ?? cached?.turnover ?? null,
          return_1w: returns?.return_1w ?? cached?.return_1w ?? null,
          return_1m: returns?.return_1m ?? cached?.return_1m ?? null,
          return_3m: returns?.return_3m ?? cached?.return_3m ?? null,
          return_6m: returns?.return_6m ?? cached?.return_6m ?? null,
          return_ytd: returns?.return_ytd ?? cached?.return_ytd ?? null,
          sector_bars_at: returns ? now : cached?.sector_bars_at ?? null,
          market_time: snapshot?.marketTime ?? cached?.market_time ?? now,
          fetched_at: snapshot ? now : cached?.fetched_at ?? now,
        }];
      });
      if (upserts.length) {
        const { error: upsertError } = await supabase
          .from("market_pulse_latest")
          .upsert(upserts, { onConflict: "user_id,symbol" });
        if (upsertError) throw upsertError;
      }
      const desiredSymbols = new Set(desired.map((item) => item.symbol));
      const staleSymbols = (cachedRows || []).filter((row) => !desiredSymbols.has(String(row.symbol).toUpperCase())).map((row) => row.symbol);
      if (staleSymbols.length) {
        const { error: cleanupError } = await supabase
          .from("market_pulse_latest")
          .delete()
          .eq("user_id", authenticatedUserId)
          .in("symbol", staleSymbols);
        if (cleanupError) throw cleanupError;
      }
      const { data: rows, error: rowsError } = await supabase
        .from("market_pulse_latest")
        .select("*")
        .eq("user_id", authenticatedUserId)
        .order("symbol");
      if (rowsError) throw rowsError;
      return new Response(JSON.stringify({
        source: "webull",
        fetched_at: now,
        watchlist_count: desired.filter((item) => item.isWatchlist).length,
        updated: snapshots.length,
        cached: Math.max(desired.length - pending.length, 0),
        failures,
        rows: rows || [],
      }), { headers: jsonHeaders });
    }

    if (body?.action === "valuation_quote") {
      const instrumentId = String(body?.instrument_id || "").trim();
      if (!instrumentId) return new Response(JSON.stringify({ error: "instrument_id is required" }), { status: 400, headers: jsonHeaders });
      const [{ data: watchlistItem, error: watchlistError }, { data: instrument, error: instrumentError }] = await Promise.all([
        supabase.from("watchlist_items").select("instrument_id").eq("instrument_id", instrumentId).maybeSingle(),
        supabase.from("instruments").select("id,symbol,asset_type").eq("id", instrumentId).eq("user_id", authenticatedUserId).eq("asset_type", "stock").maybeSingle(),
      ]);
      if (watchlistError) throw watchlistError;
      if (instrumentError) throw instrumentError;
      if (!watchlistItem || !instrument) return new Response(JSON.stringify({ error: "A Watchlist stock is required" }), { status: 404, headers: jsonHeaders });
      const snapshot = await fetchSnapshot(instrument as Instrument);
      const { error: priceError } = await supabase.rpc("api_record_instrument_price", {
        p_instrument_id: instrumentId,
        p_price: snapshot.price,
        p_market_time: snapshot.marketTime,
        p_source: "webull",
      });
      if (priceError) throw priceError;
      const logoFailure = await syncInstrumentLogos(supabase, [{
        instrumentId,
        webullInstrumentId: snapshot.webullInstrumentId,
        logoUrl: snapshot.logoUrl,
      }]);
      if (logoFailure) throw new Error(`Logo refresh: ${logoFailure}`);
      return new Response(JSON.stringify({
        symbol: instrument.symbol,
        price: snapshot.price,
        market_time: snapshot.marketTime,
        fetched_at: new Date().toISOString(),
        source: "webull",
      }), { headers: jsonHeaders });
    }

    if (body?.action === "chart") {
      const instrumentId = String(body?.instrument_id || "");
      if (!instrumentId) return new Response(JSON.stringify({ error: "instrument_id is required" }), { status: 400, headers: jsonHeaders });
      const timespan = chartTimespan(body?.timespan);
      const chartConfig = chartConfigs[timespan];
      const chartClient = internalUserId ? admin : supabase;
      const { data: instrument, error: instrumentError } = await chartClient
        .from("instruments")
        .select("id,symbol,asset_type")
        .eq("id", instrumentId)
        .eq("user_id", authenticatedUserId)
        .in("asset_type", ["stock", "etf"])
        .maybeSingle();
      if (instrumentError) throw instrumentError;
      if (!instrument) return new Response(JSON.stringify({ error: "Stock or ETF not found" }), { status: 404, headers: jsonHeaders });
      const chartInstrument = instrument as Instrument;
      const [{ data: cached, error: cacheError }, { data: latestPrices, error: latestPriceError }] = await Promise.all([
        admin
          .from("market_chart_cache")
          .select("instrument_id,symbol,bars,source,fetched_at,refresh_started_at,last_error")
          .eq("instrument_id", instrumentId)
          .eq("timespan", timespan)
          .maybeSingle(),
        chartClient
          .from("instrument_prices")
          .select("price,market_time,fetched_at")
          .eq("instrument_id", instrumentId)
          .eq("user_id", authenticatedUserId)
          .eq("source", "webull")
          .order("fetched_at", { ascending: false })
          .limit(1),
      ]);
      if (cacheError) throw cacheError;
      if (latestPriceError) throw latestPriceError;

      const latestPrice = Array.isArray(latestPrices) ? latestPrices[0] : null;
      const rawCachedBars = Array.isArray(cached?.bars) ? cached.bars : [];
      const cachedReconciliation = timespan === "D"
        ? reconcileDailyBarsWithPrice(rawCachedBars, latestPrice, cached?.fetched_at)
        : { bars: rawCachedBars, reconciled: false };
      const cachedBars = cachedReconciliation.bars;
      const stale = !cachedBars.length || cachedReconciliation.reconciled || cachedReconciliation.missingSession || chartCacheIsStale({
        timespan,
        fetchedAt: cached?.fetched_at,
        cacheWindowMs: chartConfig.cacheWindowMs,
      });
      const refreshRequested = body?.refresh === true;

      // Normal reads never wait on Webull when a usable shared cache exists.
      // A refresh request bypasses a usable cache so the background refresh path
      // can settle a daily candle after the regular session closes.
      if (cachedBars.length && !refreshRequested) {
        return new Response(JSON.stringify({
          symbol: instrument.symbol,
          source: cached.source || "webull",
          timespan,
          fetched_at: cached.fetched_at,
          cached: true,
          stale,
          live_price: latestPrice?.price ?? null,
          live_market_time: latestPrice?.market_time ?? null,
          bars: cachedBars,
        }), { headers: jsonHeaders });
      }

      const { data: claimed, error: claimError } = await admin.rpc("api_claim_market_chart_refresh", {
        p_instrument_id: instrumentId,
        p_symbol: instrument.symbol,
        p_asset_type: instrument.asset_type,
        p_timespan: timespan,
        p_lease_seconds: 90,
      });
      if (claimError) throw claimError;
      if (!claimed && cachedBars.length) {
        return new Response(JSON.stringify({
          symbol: instrument.symbol,
          source: cached.source || "webull",
          timespan,
          fetched_at: cached.fetched_at,
          cached: true,
          stale: true,
          refreshing: true,
          live_price: latestPrice?.price ?? null,
          live_market_time: latestPrice?.market_time ?? null,
          bars: cachedBars,
        }), { headers: jsonHeaders });
      }
      if (!claimed) {
        return new Response(JSON.stringify({ error: `${instrument.symbol}: chart refresh is already running` }), { status: 409, headers: jsonHeaders });
      }

      try {
        const [fetchedBars, freshSnapshot] = await Promise.all([
          fetchHistoricalBars(chartInstrument, chartConfig.count, timespan),
          timespan === "D" ? fetchSnapshot(chartInstrument).catch(() => null) : Promise.resolve(null),
        ]);
        const fetchedAt = new Date().toISOString();
        const effectivePrice = freshSnapshot
          ? { price: freshSnapshot.price, market_time: freshSnapshot.marketTime, day_bar: freshSnapshot.dayBar }
          : latestPrice;
        const bars = timespan === "D"
          ? reconcileDailyBarsWithPrice(fetchedBars, effectivePrice, fetchedAt).bars
          : timespan === "M60" ? mergeHourlyHistory(cachedBars, fetchedBars, chartConfig.count) : fetchedBars;
        const { error: writeError } = await admin.from("market_chart_cache").upsert({
          instrument_id: instrumentId,
          symbol: instrument.symbol.trim().toUpperCase(),
          asset_type: instrument.asset_type,
          timespan,
          bars,
          source: "webull",
          fetched_at: fetchedAt,
          refresh_started_at: null,
          last_error: null,
          updated_at: fetchedAt,
        }, { onConflict: "instrument_id,timespan" });
        if (writeError) throw writeError;
        return new Response(JSON.stringify({
          symbol: instrument.symbol,
          source: "webull",
          timespan,
          fetched_at: fetchedAt,
          cached: false,
          stale: false,
          live_price: freshSnapshot?.price ?? latestPrice?.price ?? null,
          live_market_time: freshSnapshot?.marketTime ?? latestPrice?.market_time ?? null,
          live_day_bar: freshSnapshot?.dayBar ?? null,
          bars,
        }), { headers: jsonHeaders });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        await admin.from("market_chart_cache").update({
          refresh_started_at: null,
          last_error: detail.slice(0, 500),
          updated_at: new Date().toISOString(),
        }).eq("instrument_id", instrumentId).eq("timespan", timespan);
        if (cachedBars.length) {
          return new Response(JSON.stringify({
            symbol: instrument.symbol,
            source: cached.source || "webull",
            timespan,
            fetched_at: cached.fetched_at,
            cached: true,
            stale: true,
            refresh_error: detail,
            live_price: latestPrice?.price ?? null,
            live_market_time: latestPrice?.market_time ?? null,
            bars: cachedBars,
          }), { headers: jsonHeaders });
        }
        throw error;
      }
    }

    const force = body?.force === true;
    const portfolioOnly = action === "portfolio_prices";
    const portfolioClient = scheduledPortfolioRefresh ? admin : supabase;
    const recordPortfolioPrice = (
      instrumentId: string,
      price: number,
      marketTime: string,
      source: string,
    ) => scheduledPortfolioRefresh
      ? admin.from("instrument_prices").insert({
          user_id: authenticatedUserId,
          instrument_id: instrumentId,
          price,
          source,
          market_time: marketTime,
        })
      : supabase.rpc("api_record_instrument_price", {
          p_instrument_id: instrumentId,
          p_price: price,
          p_market_time: marketTime,
          p_source: source,
        });
    const massiveApiKey = Deno.env.get("MASSIVE_API_KEY") || "";
    const optionOwnerUserId = Deno.env.get("OPTIONS_OPRA_OWNER_USER_ID")?.trim()
      || Deno.env.get("OPTIONS_EOD_OWNER_USER_ID")?.trim()
      || "";
    const optionPriceAccess = Boolean(optionOwnerUserId && authenticatedUserId === optionOwnerUserId);
    const massiveFallbackAccess = Boolean(massiveApiKey && optionPriceAccess);
    const [{ data: targets, error: targetError }, { data: positions, error: positionError }, watchlistResult] = await Promise.all([
      portfolioClient
        .from("allocation_targets")
        .select("instrument_id,portfolios!inner(user_id)")
        .eq("portfolios.user_id", authenticatedUserId)
        .eq("is_active", true),
      portfolioClient.from("position_balances").select("instrument_id").eq("user_id", authenticatedUserId).gt("quantity", 0),
      portfolioOnly
        ? Promise.resolve({ data: [], error: null })
        : portfolioClient.from("watchlist_items").select("instrument_id").eq("user_id", authenticatedUserId),
    ]);
    if (targetError) throw targetError;
    if (positionError) throw positionError;
    // Keep the existing portfolio price refresh working before migration 011 is installed.
    const watchlist = watchlistResult.error ? [] : (watchlistResult.data || []);
    const activeIds = [...new Set([...(targets || []), ...(positions || []), ...watchlist].map((item) => item.instrument_id).filter(Boolean))];
    if (!activeIds.length) return new Response(JSON.stringify({
      updated: 0,
      stock_updated: 0,
      option_updated: 0,
      option_price_access: optionPriceAccess,
      price_updates: [],
      skipped: true,
      reason: "No active instruments",
    }), { headers: jsonHeaders });

    const { data: instruments, error: instrumentError } = await portfolioClient
      .from("instruments")
      .select("id,symbol,asset_type,underlying_symbol,option_type,strike,expiry")
      .eq("user_id", authenticatedUserId)
      .in("id", activeIds)
      .in("asset_type", ["stock", "etf", "option"])
      .order("symbol")
      .limit(300);
    if (instrumentError) throw instrumentError;
    if (!instruments?.length) return new Response(JSON.stringify({
      updated: 0,
      stock_updated: 0,
      option_updated: 0,
      option_price_access: optionPriceAccess,
      price_updates: [],
      skipped: true,
      reason: "No supported instruments",
    }), { headers: jsonHeaders });

    const stockInstruments = instruments.filter((item) => ["stock", "etf"].includes(item.asset_type)) as Instrument[];
    let pending = stockInstruments;
    if (!force && pending.length) {
      const cutoff = new Date(Date.now() - refreshWindowMs).toISOString();
      const { data: fresh, error: freshError } = await portfolioClient
        .from("instrument_prices")
        .select("instrument_id")
        .eq("user_id", authenticatedUserId)
        .in("instrument_id", pending.map((item) => item.id))
        .eq("source", "webull")
        .gte("fetched_at", cutoff);
      if (freshError) throw freshError;
      const freshIds = new Set((fresh || []).map((item) => item.instrument_id));
      pending = pending.filter((item) => !freshIds.has(item.id));
    }

    const snapshots = pending.length ? await mapLimit(pending, 6, fetchSnapshot) : [];
    const successes = snapshots.filter((result): result is PromiseFulfilledResult<PriceResult> => result.status === "fulfilled");
    const failures = snapshots.flatMap((result, index) => result.status === "rejected"
      ? [{ symbol: pending[index].symbol, message: result.reason instanceof Error ? result.reason.message : String(result.reason) }]
      : []);
    const writes = await Promise.all(successes.map(({ value }) => recordPortfolioPrice(
      value.instrument.id,
      value.price,
      value.marketTime,
      "webull",
    )));
    writes.forEach((result, index) => {
      if (result.error) failures.push({ symbol: successes[index].value.instrument.symbol, message: result.error.message });
    });
    const responseFetchedAt = new Date().toISOString();
    const priceUpdates = successes.flatMap(({ value }, index) => writes[index].error ? [] : [{
      instrument_id: value.instrument.id,
      price: value.price,
      source: "webull",
      market_time: value.marketTime,
      fetched_at: responseFetchedAt,
    }]);
    const logoFailure = scheduledPortfolioRefresh ? null : await syncInstrumentLogos(supabase, successes.map(({ value }) => ({
      instrumentId: value.instrument.id,
      webullInstrumentId: value.webullInstrumentId,
      logoUrl: value.logoUrl,
    })));
    if (logoFailure) failures.push({ symbol: "logos", message: logoFailure });
    const stockUpdated = writes.filter((result) => !result.error).length;

    const openPositionIds = new Set((positions || []).map((item) => item.instrument_id));
    const today = new Date().toISOString().slice(0, 10);
    const optionInstruments = optionPriceAccess
      ? instruments.filter((item) => item.asset_type === "option" && openPositionIds.has(item.id) && String(item.expiry || "") >= today) as OptionInstrument[]
      : [];
    let optionPending = optionInstruments;
    let optionPriceRows: Record<string, unknown>[] = [];
    if (optionInstruments.length) {
      const { data: priceRows, error: priceRowsError } = await portfolioClient
        .from("instrument_prices")
        .select("instrument_id,source,market_time,fetched_at")
        .eq("user_id", authenticatedUserId)
        .in("instrument_id", optionInstruments.map((item) => item.id))
        .order("fetched_at", { ascending: false })
        .limit(500);
      if (priceRowsError) throw priceRowsError;
      optionPriceRows = priceRows || [];
      const optionCutoff = Date.now() - refreshWindowMs;
      const freshOptionIds = new Set(optionPriceRows
        .filter((item) => item.source === "webull_opra" && new Date(String(item.fetched_at)).getTime() >= optionCutoff)
        .map((item) => item.instrument_id));
      optionPending = optionInstruments.filter((item) => !freshOptionIds.has(item.id));
    }
    const latestOptionPrice = new Map<string, Record<string, unknown>>();
    optionPriceRows.forEach((item) => {
      const id = String(item.instrument_id);
      if (!latestOptionPrice.has(id)) latestOptionPrice.set(id, item);
    });

    const webullOptionPending = optionPending.slice(0, 20);
    const webullSymbolById = new Map(webullOptionPending.map((instrument) => [
      instrument.id,
      buildMassiveOptionTicker(instrument).replace(/^O:/, ""),
    ]));
    let webullQuotes: Array<Record<string, unknown>> = [];
    let webullRequestError = "";
    if (webullOptionPending.length) {
      try {
        webullQuotes = await fetchOptionSnapshots([...webullSymbolById.values()]);
      } catch (error) {
        webullRequestError = error instanceof Error ? error.message : String(error);
      }
    }
    const webullQuoteBySymbol = new Map<string, Record<string, unknown>>(webullQuotes
      .filter(Boolean)
      .map((quote) => [String(quote.symbol || ""), quote]));
    let optionUpdated = 0;
    let optionProtected = 0;
    let optionWebullUpdated = 0;
    const massiveFallbackPending: OptionInstrument[] = [];
    for (const instrument of webullOptionPending) {
      const webullSymbol = webullSymbolById.get(instrument.id) || "";
      const quote = webullQuoteBySymbol.get(webullSymbol);
      const mark = optionPortfolioMark(quote);
      if (!mark) {
        massiveFallbackPending.push(instrument);
        continue;
      }
      if (!shouldRecordOptionEod(latestOptionPrice.get(instrument.id), mark)) {
        optionProtected += 1;
        continue;
      }
      const write = await recordPortfolioPrice(instrument.id, mark.price, mark.marketTime, "webull_opra");
      if (write.error) {
        failures.push({ symbol: instrument.symbol, message: write.error.message });
        massiveFallbackPending.push(instrument);
      } else {
        optionUpdated += 1;
        optionWebullUpdated += 1;
        priceUpdates.push({
          instrument_id: instrument.id,
          price: mark.price,
          source: "webull_opra",
          market_time: mark.marketTime,
          fetched_at: responseFetchedAt,
        });
      }
    }

    if (webullRequestError && webullOptionPending.length) {
      failures.push({ symbol: "options", message: webullRequestError });
      massiveFallbackPending.splice(0, massiveFallbackPending.length, ...webullOptionPending);
    }

    const limitedMassiveFallback = massiveFallbackAccess
      ? [...new Map(massiveFallbackPending.map((instrument) => [instrument.id, instrument])).values()].slice(0, optionEodRequestLimit)
      : [];
    const massiveSnapshots = limitedMassiveFallback.length
      ? await mapLimit(limitedMassiveFallback, 1, (instrument) => fetchMassiveOptionEod(instrument, massiveApiKey))
      : [];
    let optionMassiveUpdated = 0;
    for (let index = 0; index < massiveSnapshots.length; index += 1) {
      const result = massiveSnapshots[index];
      if (result.status === "rejected") {
        failures.push({
          symbol: limitedMassiveFallback[index].symbol,
          message: result.reason instanceof Error ? result.reason.message : String(result.reason),
        });
        continue;
      }
      const quote = result.value;
      if (!shouldRecordOptionEod(latestOptionPrice.get(quote.instrument.id), quote)) {
        optionProtected += 1;
        continue;
      }
      const write = await recordPortfolioPrice(quote.instrument.id, quote.price, quote.marketTime, "massive_eod");
      if (write.error) failures.push({ symbol: quote.instrument.symbol, message: write.error.message });
      else {
        optionUpdated += 1;
        optionMassiveUpdated += 1;
        priceUpdates.push({
          instrument_id: quote.instrument.id,
          price: quote.price,
          source: "massive_eod",
          market_time: quote.marketTime,
          fetched_at: responseFetchedAt,
        });
      }
    }
    const deferredOptions = Math.max(optionPending.length - webullOptionPending.length, 0);
    const updated = stockUpdated + optionUpdated;
    const checked = pending.length + webullOptionPending.length;
    return new Response(JSON.stringify({
      updated,
      stock_updated: stockUpdated,
      option_updated: optionUpdated,
      option_webull_updated: optionWebullUpdated,
      option_massive_updated: optionMassiveUpdated,
      option_price_access: optionPriceAccess,
      price_updates: priceUpdates,
      option_checked: webullOptionPending.length,
      option_cached: Math.max(optionInstruments.length - optionPending.length, 0),
      option_protected: optionProtected,
      option_deferred: deferredOptions,
      checked,
      skipped: checked === 0,
      failures,
    }), {
      status: updated || checked === 0 || failures.length === 0 ? 200 : 502,
      headers: jsonHeaders,
    });
  } catch (error) {
    console.error("refresh-stock-prices failed", error instanceof Error ? error.message : error);
    return new Response(JSON.stringify({ error: error instanceof Error ? error.message : "Price refresh failed" }), { status: 500, headers: jsonHeaders });
  }
});
