import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { classify, parseFeed, priceMove, sameEvent, WINDOW_MINUTES } from '../signals.mjs';

const now = Date.now();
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
  lastRunAt: 0, lastSuccessAt: 0, lastError: '',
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
const alerts = [];
const cutoff = now - 8 * 24 * 60 * 60_000;

function cleanState() {
  for (const [id, row] of Object.entries(state.seen)) if (row.at < cutoff) delete state.seen[id];
  for (const [key, at] of Object.entries(state.cooldowns)) if (at < now - 48 * 60 * 60_000) delete state.cooldowns[key];
  state.events = state.events.filter((event) => event.publishedAt >= cutoff).slice(0, 200);
  for (const [symbol, samples] of Object.entries(state.priceSamples)) {
    state.priceSamples[symbol] = (samples || []).filter(([at]) => at >= now - (WINDOW_MINUTES + 4) * 60_000).slice(-400);
  }
}
function hash(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 20);
}
function formatUsd(value) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(value);
}
function directionText(direction) {
  return ({ up: '偏利多', down: '偏利空', mixed: '多空交织', pending: '待判断', flat: '关联较弱' })[direction] || '待判断';
}
function eventSummary(event) {
  const markets = [];
  if (event.scope.includes('BTC')) markets.push('BTC ' + directionText(event.btc));
  if (event.scope.includes('US')) markets.push((event.affected && event.affected.length ? event.affected.join('/') : '美股') + ' ' + directionText(event.us));
  return markets.join(' · ') || '待判断';
}
function eventKey(event) {
  return event.id + ':' + event.category + ':' + event.btc + ':' + event.us + ':' + ((event.affected || []).join(','));
}
function isNewAlert(event, firstRun) {
  return !firstRun && event.publishedAt >= state.lastRunAt - 2 * 60_000 &&
    (event.priority === 'high' || alertPriority === 'medium');
}
function addEvent(event, firstRun) {
  const related = state.events.find((existing) => sameEvent(existing, event));
  if (related) {
    const sources = related.sources || [];
    if (related.source !== event.source && !sources.some((source) => source.link === event.link)) {
      related.sources = sources.concat([{ name: event.sourceName, link: event.link }]).slice(0, 4);
    }
    if (eventKey(related) !== eventKey(event)) Object.assign(related, event, { sources: related.sources });
    return;
  }
  state.events.unshift(event);
  if (isNewAlert(event, firstRun)) alerts.push({ type: 'news', event });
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
    const firstRun = !state.initialized[feed.id];
    for (const item of items) {
      if (item.publishedAt > now + 5 * 60_000 || item.publishedAt < cutoff) continue;
      const judgment = classify(item, watchlist);
      if (!judgment) continue;
      const signature = judgment.category + '/' + judgment.btc + '/' + judgment.us + '/' + judgment.affected.join(',');
      const previous = state.seen[item.id];
      if (previous && previous.signature === signature) continue;
      state.seen[item.id] = { at: item.publishedAt, signature };
      addEvent({ ...item, ...judgment, detectedAt: now }, firstRun);
    }
    state.initialized[feed.id] = true;
    return { name: feed.name, count: items.length };
  } catch (error) {
    errors.push(feed.name + ': ' + error.message);
    return { name: feed.name, count: 0, error: error.message };
  }
}

function rememberPrice(symbol, price, at, threshold, side, source) {
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(at)) return;
  const samples = state.priceSamples[symbol] || [];
  state.priceSamples[symbol] = samples;
  if (!samples.length || at - samples.at(-1)[0] >= 60_000) samples.push([at, price]);
  while (samples.length && samples[0][0] < now - (WINDOW_MINUTES + 4) * 60_000) samples.shift();
  const move = priceMove(samples, at, price, threshold);
  if (!move) return;
  const key = symbol + ':' + move.direction;
  if (now - (state.cooldowns[key] || 0) < 25 * 60_000) return;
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
  addEvent(event, false);
  alerts.push({ type: 'price', event });
}

async function pollPrices() {
  try {
    const response = await fetchText('https://api.exchange.coinbase.com/products/BTC-USD/ticker');
    const ticker = await response.json();
    rememberPrice('BTC-USD', Number(ticker.price), Date.parse(ticker.time), btcThreshold, 'BTC', 'Coinbase');
  } catch (error) {
    errors.push('Coinbase: ' + error.message);
  }
  if (!alpacaKey || !alpacaSecret) return;
  try {
    const query = new URLSearchParams({ symbols: watchlist.join(','), feed: stockFeed });
    const response = await fetchText('https://data.alpaca.markets/v2/stocks/snapshots?' + query, {
      headers: { 'APCA-API-KEY-ID': alpacaKey, 'APCA-API-SECRET-KEY': alpacaSecret },
    });
    const snapshots = await response.json();
    for (const symbol of watchlist) {
      const trade = snapshots[symbol] && snapshots[symbol].latestTrade;
      if (trade) rememberPrice(symbol, Number(trade.p), Date.parse(trade.t), usThreshold, 'US', 'Alpaca ' + stockFeed.toUpperCase());
    }
  } catch (error) {
    errors.push('Alpaca: ' + error.message);
  }
}

async function sendAlert(alert) {
  if (!ntfyTopic) throw new Error('没有配置 NTFY_TOPIC');
  const event = alert.event;
  const title = (event.priority === 'high' ? '高影响 · ' : '') + event.label;
  const message = event.title + '\n' + eventSummary(event) + '\n\n' + event.reason + '\n来源：' + event.sourceName + '\n' + event.link;
  const priority = event.priority === 'high' ? 'urgent' : 'default';
  const tags = [event.btc === 'up' || event.us === 'up' ? 'chart_with_upwards_trend' : event.btc === 'down' || event.us === 'down' ? 'chart_with_downwards_trend' : 'warning'];
  await fetchText(ntfyServer + '/' + encodeURIComponent(ntfyTopic), {
    method: 'POST',
    headers: { Title: title, Priority: priority, Tags: tags.join(','), Click: event.link, 'Content-Type': 'text/plain; charset=utf-8' },
    body: message,
  });
}

cleanState();
const polled = await Promise.all(feeds.map(pollFeed));
await pollPrices();
for (const alert of alerts) {
  try {
    await sendAlert(alert);
    alert.sent = true;
  } catch (error) {
    errors.push('手机推送: ' + error.message);
  }
}
state.lastRunAt = now;
state.lastSuccessAt = errors.length ? state.lastSuccessAt : now;
state.lastError = errors.slice(0, 5).join(' | ');
state.events.sort((a, b) => b.publishedAt - a.publishedAt);
saveState(state);
console.log(JSON.stringify({
  at: new Date(now).toISOString(),
  watchlist,
  feeds: polled,
  alerts: alerts.map(({ event, sent, type }) => ({ type, sent: Boolean(sent), label: event.label, impact: eventSummary(event) })),
  errors,
  alpaca: Boolean(alpacaKey && alpacaSecret),
  statePath,
}, null, 2));
if (alerts.some((alert) => !alert.sent)) process.exitCode = 1;
