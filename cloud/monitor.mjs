import { readFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { classify, directions, parseFeed, priceMove, sameEvent, WINDOW_MINUTES } from '../signals.mjs';

const now = Date.now();
const minute = 60_000;
const statePath = process.env.RADAR_STATE_FILE || '.radar-state/state.json';
const watchlist = [...new Set((process.env.WATCHLIST || 'SPY,QQQ,NVDA').split(/[,\s]+/).map((symbol) => symbol.trim().toUpperCase()).filter(Boolean))].slice(0, 8);
const alertPriority = process.env.NEWS_PRIORITY === 'medium' ? 'medium' : 'high';
const btcThreshold = Number(process.env.BTC_ALERT_PCT || 1);
const usThreshold = Number(process.env.US_ALERT_PCT || 2);
const ntfyServer = (process.env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/+$/, '');
const ntfyTopic = process.env.NTFY_TOPIC && process.env.NTFY_TOPIC.trim();
const alpacaKey = process.env.ALPACA_KEY_ID && process.env.ALPACA_KEY_ID.trim();
const alpacaSecret = process.env.ALPACA_SECRET_KEY && process.env.ALPACA_SECRET_KEY.trim();
const stockFeed = process.env.ALPACA_FEED === 'sip' ? 'sip' : 'iex';
const httpTimeout = Number(process.env.HTTP_TIMEOUT_MS || 12000);

const feeds = [
  { id: 'cnbc', name: 'CNBC', url: 'https://www.cnbc.com/id/100003114/device/rss/rss.html' },
  { id: 'cnbc-econ', name: 'CNBC Economy', url: 'https://www.cnbc.com/id/20910258/device/rss/rss.html' },
  { id: 'fed', name: '美联储', url: 'https://www.federalreserve.gov/feeds/press_monetary.xml' },
  { id: 'bls-cpi', name: '美国劳工统计局 CPI', url: 'https://www.bls.gov/feed/cpi.rss' },
  { id: 'bls-jobs', name: '美国劳工统计局就业', url: 'https://www.bls.gov/feed/empsit.rss' },
  { id: 'mw', name: 'MarketWatch', url: 'https://feeds.content.dowjones.io/public/rss/mw_topstories' },
  { id: 'wsj', name: 'WSJ Markets', url: 'https://feeds.content.dowjones.io/public/rss/RSSMarketsMain' },
  { id: 'block', name: 'The Block', url: 'https://www.theblock.co/rss.xml' },
  { id: 'ct', name: 'Cointelegraph', url: 'https://cointelegraph.com/rss' },
];

const defaults = {
  initialized: {}, seen: {}, events: [], priceSamples: { 'BTC-USD': [] }, cooldowns: {},
  lastRunAt: 0, pendingAlerts: [], testNoticeSent: false,
};
function loadState() {
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    return {
      ...defaults, ...parsed,
      initialized: { ...defaults.initialized, ...parsed.initialized },
      seen: { ...defaults.seen, ...parsed.seen },
      priceSamples: { ...defaults.priceSamples, ...parsed.priceSamples },
      cooldowns: { ...defaults.cooldowns, ...parsed.cooldowns },
    };
  } catch (error) {
    if (error.code === 'ENOENT') return structuredClone(defaults);
    throw new Error('无法读取状态文件: ' + error.message);
  }
}
function saveState(value) {
  mkdirSync(dirname(statePath), { recursive: true });
  const temporary = statePath + '.' + process.pid + '.tmp';
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  renameSync(temporary, statePath);
}
const state = loadState();
const errors = [];
const cutoff = now - 8 * 24 * 60 * 60_000;

function cleanState() {
  for (const [id, row] of Object.entries(state.seen)) if (row.at < cutoff) delete state.seen[id];
  for (const [key, at] of Object.entries(state.cooldowns)) if (at < now - 48 * 60 * 60_000) delete state.cooldowns[key];
  state.events = state.events.filter((event) => event.publishedAt >= cutoff).slice(0, 200);
  state.pendingAlerts = state.pendingAlerts.filter(({ queuedAt }) => now - queuedAt < 60 * minute);
  for (const [symbol, samples] of Object.entries(state.priceSamples)) {
    state.priceSamples[symbol] = (samples || []).filter(([at]) => at >= now - (WINDOW_MINUTES + 4) * 60_000).slice(-400);
  }
}
function formatUsd(value) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(value);
}
function eventSummary(event) {
  const equity = event.affected?.length ? '美股 ' + event.affected.join('/') : '美股';
  return 'BTC ' + directions[event.btc] + ' · ' + equity + ' ' + directions[event.us];
}
function addNews(event, previousCheck) {
  const related = state.events.find((existing) => sameEvent(existing, event));
  if (related?.id === event.id) {
    Object.assign(related, event);
    return;
  }
  if (related) {
    const sources = related.sources || [];
    if (related.source !== event.source && !sources.some((source) => source.link === event.link)) {
      related.sources = sources.concat([{ name: event.sourceName, link: event.link }]).slice(0, 4);
    }
    return;
  }
  state.events.unshift(event);
  const fresh = previousCheck && event.publishedAt >= Math.max(previousCheck - 15 * minute, now - 60 * minute);
  if (fresh && (event.priority === 'high' || alertPriority === 'medium')) enqueue('news', event);
}

function enqueue(type, event) {
  if (ntfyTopic) state.pendingAlerts.push({ type, event, queuedAt: now });
}

async function fetchText(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { 'user-agent': 'MarketRadarCloud/1.0 (personal alerts)', ...(options.headers || {}) },
    signal: AbortSignal.timeout(httpTimeout),
  });
  if (!response.ok) {
    const error = new Error('HTTP ' + response.status);
    error.status = response.status;
    throw error;
  }
  return response;
}

async function pollFeed(feed) {
  try {
    const response = await fetchText(feed.url, { headers: { accept: 'application/rss+xml, application/atom+xml, text/xml, application/xml' } });
    const items = parseFeed(await response.text(), feed).sort((a, b) => a.publishedAt - b.publishedAt);
    if (!items.length) throw new Error('没有可识别的新闻条目');
    const lastCheck = state.initialized[feed.id];
    const previousCheck = lastCheck === true ? state.lastRunAt : lastCheck;
    for (const item of items) {
      if (item.publishedAt > now + 5 * 60_000 || item.publishedAt < cutoff) continue;
      const judgment = classify(item, watchlist);
      if (!judgment) continue;
      const signature = judgment.category + '/' + judgment.btc + '/' + judgment.us + '/' + judgment.affected.join(',');
      const previous = state.seen[item.id];
      if (previous && previous.signature === signature) continue;
      state.seen[item.id] = { at: item.publishedAt, signature };
      const { summary, ...article } = item;
      addNews({ ...article, ...judgment, detectedAt: now }, previousCheck);
    }
    state.initialized[feed.id] = now;
    return { name: feed.name, count: items.length };
  } catch (error) {
    errors.push(feed.name + ': ' + error.message);
    return { name: feed.name, count: 0, error: error.message };
  }
}

function rememberPrice(symbol, price, at, threshold, side, source, recentBars) {
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(at) || now - at > 2 * minute || at > now + minute) return false;
  const earliest = at - (WINDOW_MINUTES + 3) * minute;
  const samples = [...new Map([...(state.priceSamples[symbol] ?? []), ...recentBars, [at, price]])]
    .filter(([time, value]) => time >= earliest && time <= at && Number.isFinite(value) && value > 0)
    .sort(([left], [right]) => left - right);
  state.priceSamples[symbol] = samples;
  if (!Number.isFinite(threshold) || threshold <= 0) return true;
  const move = priceMove(samples, at, price, threshold);
  if (!move) return true;
  const key = symbol + ':' + move.direction;
  if (now - (state.cooldowns[key] || 0) < 25 * minute) return true;
  state.cooldowns[key] = now;
  const event = {
    id: 'price-' + symbol + '-' + move.direction + '-' + now,
    category: 'price',
    label: (symbol === 'BTC-USD' ? 'BTC' : symbol) + ' ' + WINDOW_MINUTES + ' 分钟' + (move.direction === 'up' ? '急涨' : '急跌'),
    title: (move.percent >= 0 ? '+' : '') + move.percent.toFixed(2) + '% · ' + formatUsd(price),
    priority: 'high',
    scope: [side === 'BTC' ? 'BTC' : 'US'],
    btc: side === 'BTC' ? move.direction : 'flat',
    us: side === 'BTC' ? 'flat' : move.direction,
    affected: side === 'BTC' ? [] : [symbol],
    reason: '近 ' + WINDOW_MINUTES + ' 分钟从 ' + formatUsd(move.reference) + ' 到 ' + formatUsd(price) + '，超过 ' + threshold + '% 提醒阈值。方向对应已经发生的价格变化。',
    evidence: '成交异动',
    sourceName: source,
    link: side === 'BTC' ? 'https://exchange.coinbase.com/trade/BTC-USD' : 'https://app.alpaca.markets/',
    publishedAt: at,
    detectedAt: now,
  };
  state.events.unshift(event);
  enqueue('price', event);
  return true;
}

async function pollPrices() {
  const cb = 'https://api.exchange.coinbase.com/products/BTC-USD';
  const start = new Date(now - 21 * minute).toISOString();
  const end = new Date(now).toISOString();
  let btc = false;
  try {
    const interval = new URLSearchParams({ start, end, granularity: '60' });
    const [ticker, candles] = await Promise.all([
      fetchText(cb + '/ticker').then((response) => response.json()),
      fetchText(cb + '/candles?' + interval).then((response) => response.json()).catch((error) => {
        errors.push('Coinbase 分钟行情: ' + error.message);
        return [];
      }),
    ]);
    const bars = candles.map(([time, , , , close]) => [time * 1000 + minute, Number(close)]);
    btc = rememberPrice('BTC-USD', Number(ticker.price), Date.parse(ticker.time), btcThreshold, 'BTC', 'Coinbase', bars);
    if (!btc) errors.push('Coinbase: 最近成交暂不可用');
  } catch (error) {
    errors.push('Coinbase: ' + error.message);
  }
  if (!alpacaKey || !alpacaSecret) return { btc, stockQuotes: 0 };
  let stockQuotes = 0;
  try {
    const query = new URLSearchParams({ symbols: watchlist.join(','), feed: stockFeed });
    const equity = 'https://data.alpaca.markets/v2/stocks/';
    const options = { redirect: 'error', headers: { 'APCA-API-KEY-ID': alpacaKey, 'APCA-API-SECRET-KEY': alpacaSecret } };
    const barQuery = new URLSearchParams({ ...Object.fromEntries(query), start, timeframe: '1Min', limit: '1000' });
    const [snapshots, history] = await Promise.all([
      fetchText(equity + 'snapshots?' + query, options).then((response) => response.json()),
      fetchText(equity + 'bars?' + barQuery, options).then((response) => response.json()).catch((error) => {
        errors.push('Alpaca 分钟行情: ' + error.message);
        return {};
      }),
    ]);
    for (const symbol of watchlist) {
      const trade = snapshots[symbol] && snapshots[symbol].latestTrade;
      if (!trade) continue;
      const bars = (history.bars?.[symbol] ?? []).map((row) => [Date.parse(row.t) + minute, Number(row.c)]);
      if (rememberPrice(symbol, Number(trade.p), Date.parse(trade.t), usThreshold, 'US', 'Alpaca ' + stockFeed.toUpperCase(), bars)) stockQuotes++;
    }
  } catch (error) {
    errors.push('Alpaca: ' + error.message);
  }
  return { btc, stockQuotes };
}

async function publishNotice(payload) {
  const response = await fetchText(ntfyServer + '/', {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ topic: ntfyTopic, ...payload }),
  });
  const receipt = await response.json();
  if (receipt.event !== 'message' || !receipt.id) throw new Error('ntfy 未返回消息回执');
  return receipt.id;
}

function sendAlert(event) {
  return publishNotice({
    title: (event.priority === 'high' ? '高影响 · ' : '') + event.label,
    message: eventSummary(event) + '\n' + event.title + '\n\n' + event.reason + '\n来源 ' + event.sourceName,
    priority: event.priority === 'high' ? 4 : 3,
    click: event.link,
  });
}

cleanState();
const [polled, quotes] = await Promise.all([Promise.all(feeds.map(pollFeed)), pollPrices()]);
const deliveries = [];
let pushError = false;
if (ntfyTopic && !state.testNoticeSent) {
  try {
    const receipt = await publishNotice({
      title: '盯盘雷达 · 测试通知',
      message: '云端推送已连通。之后有重大事件时，会附上 BTC 和美股的多空判断、依据及原文。',
    });
    state.testNoticeSent = true;
    deliveries.push({ type: 'test', receipt });
  } catch (error) {
    pushError = true;
    errors.push('手机推送: ' + error.message);
  }
}
if (ntfyTopic && !pushError) {
  for (const alert of state.pendingAlerts.slice(0, 8)) {
    try {
      const receipt = await sendAlert(alert.event);
      state.pendingAlerts.shift();
      deliveries.push({ type: alert.type, label: alert.event.label, impact: eventSummary(alert.event), receipt });
    } catch (error) {
      pushError = true;
      errors.push('手机推送: ' + error.message);
      break;
    }
  }
}
state.lastRunAt = now;
state.events.sort((a, b) => b.publishedAt - a.publishedAt);
saveState(state);
console.log(JSON.stringify({
  at: new Date(now).toISOString(),
  watchlist,
  feeds: polled,
  quotes,
  deliveries,
  pending: state.pendingAlerts.length,
  errors,
  alpaca: Boolean(alpacaKey && alpacaSecret),
  pushConfigured: Boolean(ntfyTopic),
}, null, 2));
if (pushError || (!quotes.btc && polled.every(({ count }) => count === 0))) process.exitCode = 1;
