import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir, host, origin, port, root } from './local.mjs';
import { classify, directions, parseFeed, priceMove, sameEvent, WINDOW_MINUTES } from './signals.mjs';

const token = randomBytes(24).toString('hex');
const now = Date.now;
const startTime = now();
const minute = 60_000;
const day = 1440 * minute;
const freshnessLimit = 15 * minute;
const nativeSupported = process.platform === 'darwin' && process.env.RADAR_NO_NATIVE !== '1';
const defaults = { symbols: ['SPY', 'QQQ', 'NVDA'], native: true, sound: true, priority: 'high', btcAlert: 1, usAlert: 2, stockFeed: 'iex', keyId: '', secretKey: '' };
const defaultStore = { events: [], alerts: [], recentSeen: {}, cooldowns: {}, initialized: {} };
const feeds = [
  { id: 'cnbc', name: 'CNBC', area: '美股与宏观', url: 'https://www.cnbc.com/id/100003114/device/rss/rss.html', interval: 30 },
  { id: 'cnbc-econ', name: 'CNBC Economy', area: '就业与通胀', url: 'https://www.cnbc.com/id/20910258/device/rss/rss.html', interval: 30 },
  { id: 'fed', name: '美联储', area: '货币政策', url: 'https://www.federalreserve.gov/feeds/press_monetary.xml', interval: 30, official: true },
  { id: 'bls-cpi', name: '美国劳工统计局', area: 'CPI', url: 'https://www.bls.gov/feed/cpi.rss', interval: 30, official: true },
  { id: 'bls-jobs', name: '美国劳工统计局', area: '非农就业', url: 'https://www.bls.gov/feed/empsit.rss', interval: 30, official: true },
  { id: 'mw', name: 'MarketWatch', area: '美股与宏观', url: 'https://feeds.content.dowjones.io/public/rss/mw_topstories', interval: 45 },
  { id: 'block', name: 'The Block', area: '比特币与加密市场', url: 'https://www.theblock.co/rss.xml', interval: 45 },
  { id: 'ct', name: 'Cointelegraph', area: '比特币与加密市场', url: 'https://cointelegraph.com/rss', interval: 60 },
];

mkdirSync(dataDir, { recursive: true, mode: 0o700 });
function readJson(filename, fallback) {
  try {
    return { ...fallback, ...JSON.parse(readFileSync(join(dataDir, filename), 'utf8')) };
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error(`无法读取 ${filename}`, { cause: error });
  }
}
function saveJson(filename, value) {
  const path = join(dataDir, filename);
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  renameSync(temporary, path);
}
let settings = readJson('settings.json', defaults);
const store = readJson('state.json', defaultStore);
const clients = new Set();
const quotes = {};
const chartHistory = {};
const pendingMoves = new Map();
const feedsStatus = new Map(feeds.map((feed) => [feed.id, {
  id: feed.id, name: feed.name, area: feed.area, official: Boolean(feed.official),
  interval: feed.interval, status: 'checking', checkedAt: null, okAt: null, currentAt: null, detail: '',
}]));
const btcStatus = { status: 'checking', okAt: null, detail: '' };
const stockStatus = { status: 'widget', okAt: null, detail: '' };
let btcOpen = null;
const stockPrevious = {};
let broadcastTimer;
let lastTest = 0;
let ending = false;

function stockConfigured() {
  return Boolean(settings.keyId && settings.secretKey);
}
function publicSettings() {
  const { keyId, secretKey, ...fields } = settings;
  return { ...fields, alpacaConfigured: stockConfigured(), nativeSupported, windowMinutes: WINDOW_MINUTES };
}
function displayQuote(quote) {
  const { sampleBucket, ...fields } = quote;
  return fields;
}
function snapshot() {
  const displayed = Object.fromEntries(Object.entries(quotes).filter(([symbol]) => symbol === 'BTC-USD' || settings.symbols.includes(symbol)).map(([symbol, quote]) => [symbol, displayQuote(quote)]));
  return {
    startTime, serverTime: now(), settings: publicSettings(),
    quotes: displayed,
    markets: { btc: btcStatus, us: stockStatus },
    feeds: [...feedsStatus.values()],
    events: store.events.filter((event) => now() - event.publishedAt < 7 * day).slice(0, 70),
    alerts: store.alerts.slice(0, 30),
  };
}

function sendEvent(event, body, to = clients) {
  if (!to.size) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(body)}\n\n`;
  for (const client of to) {
    if (client.destroyed || client.writableLength > 512_000) {
      client.destroy();
      clients.delete(client);
    } else {
      client.write(payload);
    }
  }
}
function publish() {
  if (broadcastTimer || !clients.size) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = undefined;
    sendEvent('snapshot', snapshot());
  }, 700);
}

const notificationScript = `on run a
  if (item 4 of a) is "true" then
    display notification (item 3 of a) with title (item 1 of a) subtitle (item 2 of a) sound name "Glass"
  else
    display notification (item 3 of a) with title (item 1 of a) subtitle (item 2 of a)
  end if
end run`;

function nativeNotify(title, subtitle, message, sound = settings.sound) {
  return new Promise((done) => {
    if (!nativeSupported) {
      done(false);
      return;
    }
    execFile('/usr/bin/osascript', ['-e', notificationScript, title, subtitle, message, String(sound)], { timeout: 7000 },
      (error) => { if (error) console.warn('macOS 通知命令失败'); done(!error); });
  });
}

function eventSummary(event) {
  const equity = event.affected?.length ? event.affected.join('/') : '美股';
  return event.scope.map((market) => market === 'BTC' ? `BTC ${directions[event.btc]}` : `${equity} ${directions[event.us]}`).join(' · ');
}
const notificationQueue = [];
let noticeTimer;
function deliverAlert(event, type) {
  const alert = { id: randomUUID(), eventId: event.id, type, title: event.label, summary: eventSummary(event), at: now() };
  store.alerts.unshift(alert);
  store.alerts.length = Math.min(store.alerts.length, 60);
  sendEvent('alert', alert);
  if (settings.native && nativeSupported) {
    notificationQueue.push(alert);
    if (!noticeTimer) {
      noticeTimer = setTimeout(() => {
        noticeTimer = undefined;
        const latest = notificationQueue.splice(0);
        if (!settings.native) return;
        const headline = latest[0];
        const message = latest.length === 1 ? headline.summary : `${headline.summary}\n另有 ${latest.length - 1} 条，详见盯盘雷达。`;
        void nativeNotify('盯盘雷达', headline.title, message);
      }, 1200);
    }
  }
}

function rememberEvent(event, type, alert) {
  store.events.unshift(event);
  store.events = store.events.filter((entry) => now() - entry.publishedAt < 7 * day)
    .sort((a, b) => b.publishedAt - a.publishedAt).slice(0, 220);
  if (alert) deliverAlert(event, type);
}

function failureLabel(error) {
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return '连接超时，正在重试';
  if (error.cause?.code === 'ENOTFOUND') return '网络暂无法解析';
  if (error.status === 429) return '来源要求降频';
  if (error.status === 403) return '来源拒绝访问';
  if (error.status === 401) return '密钥无效或没有权限';
  return error.status ? `来源返回 HTTP ${error.status}` : '连接暂时不可用';
}

async function fetchUpstream(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { 'user-agent': 'MarketRadarLocal/1.0 (personal market alerts)', ...options.headers },
    signal: AbortSignal.timeout(8500),
  });
  if (response.status !== 304 && !response.ok) {
    const error = new Error(`HTTP ${response.status}`);
    error.status = response.status;
    error.retryAfter = Number(response.headers.get('retry-after'));
    throw error;
  }
  return response;
}
function retrying(job, baseSeconds) {
  const poll = async () => {
    if (ending) return;
    let delay = baseSeconds;
    try {
      delay = (await job()) ?? delay;
    } catch (error) {
      console.error('数据任务异常', error.message);
    }
    if (!ending) setTimeout(poll, 1000 * delay).unref();
  };
  void poll();
}

function startFeed(feed) {
  const status = feedsStatus.get(feed.id);
  let failures = 0;
  let validators = {};
  let watched = '';
  retrying(async () => {
    const checkTime = now();
    let response;
    try {
      const watchedNow = settings.symbols.join(',');
      response = await fetchUpstream(feed.url, {
        headers: {
          accept: 'application/rss+xml, application/atom+xml, text/xml, application/xml',
          ...(watched === watchedNow ? validators : {}),
        },
      });
      if (response.status !== 304) {
        const items = parseFeed(await response.text(), feed);
        if (!items.length) throw new Error('没有可识别的新闻条目');
        const checkedAt = now();
        let changed = false;
        const firstCheck = !store.initialized[feed.id];
        for (const item of items.sort((a, b) => a.publishedAt - b.publishedAt)) {
          if (item.publishedAt > checkedAt + 5 * minute || checkedAt - item.publishedAt > 7 * day) continue;
          const judgment = classify(item, settings.symbols);
          if (!judgment) continue;
          const { summary, ...displayed } = item;
          const previous = store.recentSeen[item.id];
          const signature = `${judgment.category}/${judgment.btc}/${judgment.us}/${judgment.affected.join(',')}`;
          if (previous?.signature === signature) continue;
          const matched = store.events.find((existing) => sameEvent(existing, { ...displayed, ...judgment }));
          const corrected = matched?.id === item.id;
          let event = { ...displayed, ...judgment, detectedAt: checkedAt };
          if (corrected) {
            if (judgment.btc === 'pending' && judgment.us === 'pending' && (matched.btc !== 'pending' || matched.us !== 'pending')) continue;
            store.events = store.events.filter((existing) => existing.id !== item.id);
            event = { ...event, sources: matched.sources, detectedAt: matched.detectedAt, updatedAt: checkedAt };
          }
          store.recentSeen[item.id] = { at: item.publishedAt, signature };
          changed = true;
          if (matched && !corrected) {
            const sources = matched.sources ?? [];
            if (matched.source !== item.source && !sources.some((source) => source.link === item.link)) {
              matched.sources = [...sources, { name: item.sourceName, link: item.link }].slice(0, 4);
            }
            continue;
          }
          const fresh = checkedAt - item.publishedAt <= freshnessLimit && item.publishedAt <= checkedAt + minute;
          const afterStartup = item.publishedAt >= startTime;
          const enabled = judgment.priority === 'high' || settings.priority === 'medium';
          rememberEvent(event, 'news', enabled && fresh && (!firstCheck || afterStartup));
        }
        status.currentAt = Math.max(...items.filter((item) => item.publishedAt <= checkedAt + 5 * minute).map((item) => item.publishedAt)) || null;
        if (!Number.isFinite(status.currentAt)) status.currentAt = null;
        if (firstCheck || changed) {
          store.initialized[feed.id] = true;
          for (const [id, row] of Object.entries(store.recentSeen)) {
            if (checkedAt - row.at > 7 * day) delete store.recentSeen[id];
          }
          saveJson('state.json', store);
        }
        validators = {};
        if (response.headers.has('etag')) validators['if-none-match'] = response.headers.get('etag');
        if (response.headers.has('last-modified')) validators['if-modified-since'] = response.headers.get('last-modified');
        watched = watchedNow;
      }
      failures = 0;
      const maxAge = Number(response.headers.get('cache-control')?.match(/(?:^|,\s*)s-maxage=(\d+)/)?.[1] ?? 0);
      const interval = Math.max(feed.interval, Math.min(maxAge, 300));
      Object.assign(status, { status: 'ok', checkedAt: checkTime, okAt: now(), detail: '', interval });
      publish();
      return interval;
    } catch (error) {
      failures += 1;
      Object.assign(status, { status: 'error', checkedAt: checkTime, detail: failureLabel(error) });
      publish();
      return Math.max(Math.min(error.retryAfter || 0, 900), Math.min(feed.interval * 2 ** Math.min(failures - 1, 4), 300));
    }
  }, feed.interval);
}

const etClock = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
function withinRegularHours(time) {
  const parts = Object.fromEntries(etClock.formatToParts(time).map(({ type, value }) => [type, value]));
  const minutes = 60 * Number(parts.hour) + Number(parts.minute);
  return !['Sat', 'Sun'].includes(parts.weekday) && minutes >= 570 && minutes < 960;
}

function trackMove(symbol, price, at, source) {
  const isBTC = symbol === 'BTC-USD';
  const recent = now() - at <= (source === 'coinbase-rest' ? 22_000 : 15_000);
  if (!recent || (!isBTC && !withinRegularHours(at))) return;
  const samples = pendingMoves.get(symbol) ?? [];
  pendingMoves.set(symbol, samples);
  if (!samples.length || at - samples.at(-1)[0] >= 5_000) samples.push([at, price]);
  while (samples.length && at - samples[0][0] > (WINDOW_MINUTES + 2) * minute) samples.shift();
  const threshold = isBTC ? settings.btcAlert : settings.usAlert;
  if (!threshold) return;
  const move = priceMove(samples, at, price, threshold);
  if (!move) return;
  const key = `${symbol}:${move.direction}`;
  if (now() - (store.cooldowns[key] ?? 0) < 25 * minute) return;
  store.cooldowns[key] = now();
  for (const [name, time] of Object.entries(store.cooldowns)) {
    if (now() - time > day) delete store.cooldowns[name];
  }
  const displaySymbol = isBTC ? 'BTC' : symbol;
  const event = {
    id: randomUUID(), category: 'price', label: `${displaySymbol} ${WINDOW_MINUTES} 分钟${move.direction === 'up' ? '急涨' : '急跌'}`,
    title: `${move.percent > 0 ? '+' : ''}${move.percent.toFixed(2)}% · USD ${price.toFixed(2)}`,
    priority: 'high', scope: [isBTC ? 'BTC' : 'US'], btc: isBTC ? move.direction : 'flat', us: isBTC ? 'flat' : move.direction,
    reason: `近 ${WINDOW_MINUTES} 分钟从 USD ${move.reference.toFixed(2)} 到 USD ${price.toFixed(2)}，超过 ${threshold}% 提醒阈值。方向对应已发生的价格变化。`,
    evidence: '成交异动', affected: isBTC ? [] : [symbol],
    sourceName: isBTC ? 'Coinbase' : `Alpaca ${settings.stockFeed.toUpperCase()}`,
    publishedAt: at, detectedAt: now(),
  };
  rememberEvent(event, 'price', true);
  saveJson('state.json', store);
}

function updateQuote(symbol, price, at, source, observe) {
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(at) || at > now() + minute) return;
  const existing = quotes[symbol];
  if (existing && at < existing.time) return;
  const previous = symbol === 'BTC-USD' ? btcOpen : stockPrevious[symbol];
  quotes[symbol] = { symbol, price, time: at, source, change: previous > 0 ? (price / previous - 1) * 100 : null };
  if (observe) {
    const live = chartHistory[symbol] ?? { past: [], live: [] };
    chartHistory[symbol] = live;
    const bucket = Math.floor(at / 30_000) * 30_000;
    if (live.live.at(-1)?.[0] === bucket) live.live[live.live.length - 1] = [bucket, price];
    else live.live.push([bucket, price]);
    while (live.live.length && live.live[0][0] < at - 3 * day) live.live.shift();
    trackMove(symbol, price, at, source);
  }
  publish();
}

const cbBase = 'https://api.exchange.coinbase.com/products/BTC-USD';
let coinbaseSocket;
let lastHeartbeat = 0;
let btcRetry = 1000;
let coinbaseRestAt = 0;
function connectBTC() {
  if (ending) return;
  const ws = new WebSocket('wss://ws-feed.exchange.coinbase.com');
  coinbaseSocket = ws;
  const connectionWatch = setTimeout(() => ws.close(), 9000);
  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ type: 'subscribe', product_ids: ['BTC-USD'], channels: ['ticker', 'heartbeat'] }));
  });
  ws.addEventListener('message', ({ data }) => {
    try {
      const msg = JSON.parse(data);
      if (msg.product_id !== 'BTC-USD') return;
      lastHeartbeat = now();
      clearTimeout(connectionWatch);
      btcRetry = 1000;
      btcStatus.okAt = lastHeartbeat;
      if (msg.type === 'ticker') {
        const at = Date.parse(msg.time);
        if (now() - at <= 15_000) {
          Object.assign(btcStatus, { status: 'live', detail: '' });
          updateQuote('BTC-USD', Number(msg.price), at, 'coinbase-ws', true);
        }
      }
    } catch (error) {
      console.warn('比特币流更新失败', error.message);
    }
  });
  ws.addEventListener('close', () => {
    clearTimeout(connectionWatch);
    if (ending) return;
    Object.assign(btcStatus, { status: coinbaseRestAt > now() - 30_000 ? 'poll' : 'checking', detail: '成交推送正在重连' });
    publish();
    setTimeout(connectBTC, btcRetry).unref();
    btcRetry = Math.min(btcRetry * 2, 30_000);
  });
  ws.addEventListener('error', () => {});
}

function startBTCHistory() {
  retrying(refreshBTCTicker, 10);
  retrying(refreshBTCOpen, 60);
  retrying(refreshBTCBars, 180);
}
async function refreshBTCTicker() {
  if (coinbaseSocket?.readyState === WebSocket.OPEN && lastHeartbeat && now() - lastHeartbeat > 25_000) coinbaseSocket.close();
  if (btcStatus.status === 'live' && now() - (quotes['BTC-USD']?.time ?? 0) <= 15_000) return;
  try {
    const data = await (await fetchUpstream(`${cbBase}/ticker`)).json();
    const at = Date.parse(data.time);
    if (!Number.isFinite(at)) throw new Error('missing trade time');
    coinbaseRestAt = now();
    if (btcStatus.status !== 'live' || now() - (quotes['BTC-USD']?.time ?? 0) > 15_000) {
      Object.assign(btcStatus, { status: 'poll', okAt: now(), detail: '备用报价每 10 秒刷新' });
      updateQuote('BTC-USD', Number(data.price), at, 'coinbase-rest', true);
    }
  } catch (error) {
    if (btcStatus.status !== 'live' || now() - (quotes['BTC-USD']?.time ?? 0) > 15_000) {
      Object.assign(btcStatus, { status: 'error', detail: failureLabel(error) });
      publish();
    }
  }
}
async function refreshBTCOpen() {
  const stats = await (await fetchUpstream(`${cbBase}/stats`)).json();
  const open = Number(stats.open);
  if (open > 0) btcOpen = open;
  const quote = quotes['BTC-USD'];
  if (quote) updateQuote('BTC-USD', quote.price, quote.time, quote.source, false);
}
async function refreshBTCBars() {
  const bars = await (await fetchUpstream(`${cbBase}/candles?granularity=300`)).json();
  const history = chartHistory['BTC-USD'] ?? { past: [], live: [] };
  history.past = bars.map(([ts, , , , close]) => [(ts + 300) * 1000, Number(close)]).filter(([ts, price]) => ts <= now() && price > 0).sort((a, b) => a[0] - b[0]);
  chartHistory['BTC-USD'] = history;
}

let stockConnection;
let stockRetry;
let snapshotTimer;
let chartTimer;
let configVersion = 0;
const alpacaData = 'https://data.alpaca.markets/v2/stocks';
function stockHeaders() {
  return { 'APCA-API-KEY-ID': settings.keyId, 'APCA-API-SECRET-KEY': settings.secretKey };
}

function restartStocks() {
  const version = ++configVersion;
  clearTimeout(stockRetry);
  clearTimeout(snapshotTimer);
  clearTimeout(chartTimer);
  stockConnection?.close();
  for (const symbol of Object.keys(quotes).filter((symbol) => symbol !== 'BTC-USD')) delete quotes[symbol];
  for (const symbol of Object.keys(chartHistory).filter((symbol) => symbol !== 'BTC-USD')) delete chartHistory[symbol];
  for (const symbol of Object.keys(stockPrevious)) delete stockPrevious[symbol];
  for (const symbol of pendingMoves.keys()) if (symbol !== 'BTC-USD') pendingMoves.delete(symbol);
  Object.assign(stockStatus, { status: stockConfigured() ? 'checking' : 'widget', okAt: null, detail: '' });
  publish();
  if (!stockConfigured()) return;
  openAlpaca(version);
  void stockSnapshots(version);
  void stockCharts(version);
}

function openAlpaca(version, attempts = 0) {
  if (ending || version !== configVersion) return;
  const feed = settings.stockFeed;
  const url = `wss://stream.data.alpaca.markets/v2/${feed}`;
  const ws = new WebSocket(url);
  stockConnection = ws;
  let problem = '';
  let subscribed = false;
  const connectTimeout = setTimeout(() => ws.close(), 12_000);
  ws.addEventListener('message', ({ data }) => {
    if (version !== configVersion) return;
    try {
      const messages = JSON.parse(data);
      for (const message of messages) {
        if (message.T === 'success' && message.msg === 'connected') {
          ws.send(JSON.stringify({ action: 'auth', key: settings.keyId, secret: settings.secretKey }));
        }
        if (message.T === 'success' && message.msg === 'authenticated') {
          ws.send(JSON.stringify({ action: 'subscribe', trades: settings.symbols }));
        }
        if (message.T === 'subscription' && message.trades?.length) {
          subscribed = true;
          clearTimeout(connectTimeout);
          Object.assign(stockStatus, { status: 'live', okAt: now(), detail: '' });
          publish();
        }
        if (message.T === 'error') {
          problem = ({
            402: '密钥无效或账户没有行情权限', 405: '当前期权或股票符号订阅超限',
            406: '账户已占用实时连接', 409: '当前账户没有此行情权限',
          })[message.code] ?? `实时流返回错误 ${message.code}`;
          ws.close();
        }
        if (message.T === 't' && settings.symbols.includes(message.S) && !message.c?.some((condition) => ['I', 'Z', 'U', 'O', 'L', 'B', 'G', 'W', '1', '4', '7', '9'].includes(condition))) {
          stockStatus.okAt = now();
          updateQuote(message.S, Number(message.p), Date.parse(message.t), `alpaca-${feed}`, true);
        }
      }
    } catch (error) {
      console.warn('美股流更新失败', error.message);
    }
  });
  ws.addEventListener('error', () => {});
  ws.addEventListener('close', () => {
    clearTimeout(connectTimeout);
    if (ending || version !== configVersion) return;
    Object.assign(stockStatus, { status: 'error', detail: problem || '成交推送正在重连' });
    publish();
    stockRetry = setTimeout(() => openAlpaca(version, subscribed ? 0 : attempts + 1), Math.min(45_000, 2500 * 2 ** Math.min(attempts, 5))).unref();
  });
}

async function stockSnapshots(version) {
  if (ending || version !== configVersion) return;
  try {
    const params = new URLSearchParams({ symbols: settings.symbols.join(','), feed: settings.stockFeed });
    const rows = await (await fetchUpstream(`${alpacaData}/snapshots?${params}`, { headers: stockHeaders() })).json();
    if (version !== configVersion) return;
    for (const symbol of settings.symbols) {
      const snap = rows[symbol];
      if (!snap) continue;
      const todayBar = snap.dailyBar;
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' });
      // When the snapshot is from an earlier session, compare that trade to its preceding session.
      const trade = snap.latestTrade;
      const prev = todayBar?.t && trade?.t && today.format(Date.parse(todayBar.t)) === today.format(Date.parse(trade.t)) ? snap.prevDailyBar?.c : todayBar?.c;
      if (Number(prev) > 0) stockPrevious[symbol] = Number(prev);
      const quote = quotes[symbol];
      if (trade && (!quote || Date.parse(trade.t) >= quote.time)) {
        updateQuote(symbol, Number(trade.p), Date.parse(trade.t), quote?.time === Date.parse(trade.t) ? quote.source : 'alpaca-snapshot', false);
      } else if (quote) {
        updateQuote(symbol, quote.price, quote.time, quote.source, false);
      }
    }
    if (stockStatus.status !== 'live') {
      stockStatus.okAt = now();
      if (!stockStatus.detail) stockStatus.detail = '已取得行情快照，等待成交推送';
      publish();
    }
  } catch (error) {
    if (version === configVersion && stockStatus.status !== 'live') {
      Object.assign(stockStatus, { status: 'error', detail: failureLabel(error) });
      publish();
    }
  } finally {
    if (version === configVersion && !ending) snapshotTimer = setTimeout(() => stockSnapshots(version), 45_000).unref();
  }
}

async function stockCharts(version) {
  if (ending || version !== configVersion) return;
  try {
    const params = new URLSearchParams({
      symbols: settings.symbols.join(','), feed: settings.stockFeed,
      timeframe: '5Min', start: new Date(now() - 7 * day).toISOString(), limit: '10000', adjustment: 'raw',
    });
    const result = await (await fetchUpstream(`${alpacaData}/bars?${params}`, { headers: stockHeaders() })).json();
    if (version !== configVersion) return;
    for (const symbol of settings.symbols) {
      const rows = result.bars?.[symbol] ?? [];
      const history = chartHistory[symbol] ?? { past: [], live: [] };
      history.past = rows.map((row) => [Date.parse(row.t) + 5 * minute, Number(row.c)]).filter(([at, price]) => Number.isFinite(at) && at <= now() && price > 0);
      chartHistory[symbol] = history;
    }
  } catch {
    // The chart can still use trades that arrived during this run.
  } finally {
    if (version === configVersion && !ending) chartTimer = setTimeout(() => stockCharts(version), 120_000).unref();
  }
}

function getChart(symbol, hours) {
  const history = chartHistory[symbol] ?? { past: [], live: [] };
  const values = new Map([...history.past, ...history.live]);
  const quote = quotes[symbol];
  if (quote) values.set(quote.time, quote.price);
  const ordered = [...values].sort((a, b) => a[0] - b[0]);
  const latest = symbol === 'BTC-USD' ? now() : ordered.at(-1)?.[0] ?? now();
  const earliest = latest - hours * 60 * minute;
  return { points: ordered.filter(([at]) => at >= earliest && at <= latest + 1000), earliest, latest };
}

const files = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
]);
const staticFiles = new Map([...files].map(([route, [name, contentType]]) => [route, { contentType, body: readFileSync(join(root, 'public', name)) }]));
const csp = "default-src 'self'; style-src 'self'; script-src 'self'; frame-src https://www.tradingview-widget.com; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

function json(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(payload));
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk.toString('utf8');
    if (raw.length > 8000) throw new Error('输入过长');
  }
  return raw.length ? JSON.parse(raw) : {};
}

function validatedSettings(input) {
  const symbols = Array.isArray(input.symbols) ? [...new Set(input.symbols.map((value) => String(value).trim().toUpperCase()))] : [];
  if (!symbols.length || symbols.length > 8 || symbols.some((value) => !/^[A-Z]{1,5}(?:\.[A-Z]{1,2})?$/.test(value))) {
    throw new Error('请输入 1 至 8 个有效的美股代码。');
  }
  const btcAlert = Number(input.btcAlert);
  const usAlert = Number(input.usAlert);
  if (![btcAlert, usAlert].every((value) => Number.isFinite(value) && (value === 0 || (value >= 0.1 && value <= 30)))) {
    throw new Error('价格阈值范围为 0.1% 至 30%，输入 0 可关闭。');
  }
  const patch = {
    symbols, native: input.native === true, sound: input.sound === true,
    priority: input.priority === 'medium' ? 'medium' : 'high', btcAlert, usAlert,
    stockFeed: input.stockFeed === 'sip' ? 'sip' : 'iex',
  };
  const enteredKey = typeof input.keyId === 'string' ? input.keyId.trim() : '';
  const enteredSecret = typeof input.secretKey === 'string' ? input.secretKey.trim() : '';
  if (input.removeKeys === true) return { ...settings, ...patch, keyId: '', secretKey: '' };
  if (enteredKey || enteredSecret) {
    if (![enteredKey, enteredSecret].every((value) => /^[A-Za-z0-9_-]{8,200}$/.test(value))) throw new Error('请同时填入有效的 Alpaca Key ID 与 Secret Key。');
    return { ...settings, ...patch, keyId: enteredKey, secretKey: enteredSecret };
  }
  return { ...settings, ...patch };
}

const server = createServer(async (req, res) => {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('cross-origin-resource-policy', 'same-origin');
  if (req.headers.host !== host && req.headers.host !== `localhost:${port}`) {
    json(res, 403, { error: '仅接受本机访问' });
    return;
  }
  try {
    const url = new URL(req.url, origin);
    const route = url.pathname;
    if (req.method === 'GET' && staticFiles.has(route)) {
      const file = staticFiles.get(route);
      res.writeHead(200, { 'content-type': file.contentType, 'cache-control': 'no-store', 'content-security-policy': csp });
      res.end(file.body);
      return;
    }
    if (req.method === 'GET' && route === '/api/health') return json(res, 200, { name: 'market-radar', startTime });
    if (req.method === 'GET' && route === '/api/state') return json(res, 200, { ...snapshot(), token });
    if (req.method === 'GET' && route === '/api/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store, no-transform', connection: 'keep-alive' });
      clients.add(res);
      sendEvent('snapshot', snapshot(), new Set([res]));
      res.once('close', () => clients.delete(res));
      return;
    }
    if (req.method === 'GET' && route === '/api/chart') {
      const symbol = url.searchParams.get('symbol') ?? 'BTC-USD';
      const hours = Number(url.searchParams.get('hours') ?? 24);
      if (![1, 4, 24].includes(hours) || (symbol !== 'BTC-USD' && !settings.symbols.includes(symbol))) return json(res, 400, { error: '行情范围无效' });
      return json(res, 200, getChart(symbol, hours));
    }
    if (req.method === 'POST' && ['/api/settings', '/api/test', '/api/stop'].includes(route)) {
      if (![origin, `http://localhost:${port}`].includes(req.headers.origin) || req.headers['x-radar-token'] !== token) {
        return json(res, 403, { error: '请刷新页面后重试' });
      }
      if (route === '/api/settings') {
        const updated = validatedSettings(await readBody(req));
        const stockChanged = ['stockFeed', 'keyId', 'secretKey'].some((key) => updated[key] !== settings[key]) || updated.symbols.join(',') !== settings.symbols.join(',');
        saveJson('settings.json', updated);
        settings = updated;
        if (stockChanged) restartStocks();
        publish();
        return json(res, 200, { settings: publicSettings() });
      }
      if (route === '/api/test') {
        if (now() - lastTest < 3000) return json(res, 429, { error: '请等几秒后再测试。' });
        lastTest = now();
        const native = await nativeNotify('盯盘雷达', '测试提醒', '收到此通知表示 macOS 提醒通道可用。');
        return json(res, 200, { native, supported: nativeSupported });
      }
      if (route === '/api/stop') {
        json(res, 200, { stopped: true });
        setTimeout(shutdown, 50);
        return;
      }
    }
    json(res, 404, { error: '页面不存在' });
  } catch (error) {
    if (!res.headersSent) json(res, 400, { error: error.message.split('\n')[0] });
    else res.destroy();
  }
});

function shutdown() {
  ending = true;
  clearTimeout(noticeTimer);
  for (const response of clients) response.end();
  clients.clear();
  coinbaseSocket?.close();
  stockConnection?.close();
  server.closeAllConnections();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
server.listen(port, '127.0.0.1', () => {
  console.log(`${new Date().toISOString()} 盯盘雷达已在 ${origin} 启动`);
  connectBTC();
  startBTCHistory();
  restartStocks();
  for (const feed of feeds) startFeed(feed);
});
setInterval(() => {
  for (const response of clients) response.write(': heartbeat\n\n');
}, 18_000).unref();
