const $ = (id) => document.getElementById(id);
const currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const axisCurrency = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const axisInteger = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const shortDate = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const fullTime = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const chartTime = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const labels = { up: '偏利多', down: '偏利空', flat: '关联较弱', pending: '待判断', mixed: '多空交织' };
const symbols = { up: '↗', down: '↘', flat: '·', pending: '…', mixed: '±' };
const sourceStates = { checking: '检查中', ok: '在线', error: '暂不可用', live: '实时接入', poll: '备用轮询', widget: '报价组件' };
const tradingViewExchanges = {
  SPY: 'AMEX', DIA: 'AMEX', VOO: 'AMEX', IWM: 'AMEX',
  QQQ: 'NASDAQ', NVDA: 'NASDAQ', AAPL: 'NASDAQ', TSLA: 'NASDAQ', MSFT: 'NASDAQ', AMD: 'NASDAQ', GOOGL: 'NASDAQ',
  META: 'NASDAQ', AMZN: 'NASDAQ', COIN: 'NASDAQ', MSTR: 'NASDAQ', PLTR: 'NASDAQ', DJT: 'NASDAQ',
};
let state;
let token;
let connected = false;
let market = 'all';
let highOnly = false;
let eventKey = '';
let alertsKey = '';
let sourceKey = '';
let stockKey = '';
let stockContentKey = '';
let chartListKey = '';
let chartSymbol = 'BTC-USD';
let hours = 24;
let chartData;
let sparkData = [];
let requestVersion = 0;
let hoverX = null;

function node(tag, className, value) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (value !== undefined) el.textContent = value;
  return el;
}

function statusLabel(element, status, description) {
  element.dataset.state = status;
  element.lastElementChild.textContent = description ?? sourceStates[status] ?? '';
}

function setConnection(value) {
  connected = value;
  $('offline').hidden = value || !state;
  statusLabel($('runner-status'), value ? 'ok' : 'error', value ? '后台监控中' : state ? '后台已断开' : '连接本机');
}

function updateClock() {
  const now = new Date();
  $('clock').dateTime = now.toISOString();
  $('clock').textContent = fullTime.format(now);
}
updateClock();
setInterval(updateClock, 1000);

function compactDate(at) {
  if (!at) return '—';
  const elapsed = Date.now() - at;
  if (elapsed >= 0 && elapsed < 45_000) return '刚刚';
  if (elapsed >= 0 && elapsed < 60 * 60_000) return `${Math.max(1, Math.floor(elapsed / 60_000))} 分钟前`;
  return shortDate.format(at);
}
function formatMove(value) {
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;
}
function putChange(element, change, suffix = '') {
  element.hidden = !Number.isFinite(change);
  if (element.hidden) return;
  element.textContent = formatMove(change) + suffix;
  element.classList.toggle('up', change > 0);
  element.classList.toggle('down', change < 0);
}

function stockWidgetUrl(tickers) {
  const widget = new URL('https://www.tradingview-widget.com/embed-widget/ticker-tape/?locale=zh_CN');
  const config = {
    symbols: tickers.map((ticker) => ({
      proName: tradingViewExchanges[ticker] ? `${tradingViewExchanges[ticker]}:${ticker}` : ticker.replace('.', '-'),
      title: ticker,
    })),
    colorTheme: 'dark', isTransparent: false, showSymbolLogo: true,
    displayMode: 'compact', width: '100%', height: 60, utm_source: '127.0.0.1', utm_medium: 'widget_new', utm_campaign: 'ticker-tape',
  };
  widget.hash = encodeURIComponent(JSON.stringify(config));
  return widget.href;
}

function renderMarkets() {
  const { quotes, markets, settings } = state;
  const quote = quotes['BTC-USD'];
  const btcState = markets.btc;
  $('btc-price').textContent = quote ? currency.format(quote.price) : '—';
  putChange($('btc-change'), quote?.change, ' / 24h');
  $('btc-timestamp').textContent = quote ? `Coinbase · ${chartTime.format(quote.time)} 成交` : 'Coinbase · 等待成交';
  const stale = quote && connected && Date.now() - quote.time > 30_000;
  statusLabel($('btc-connection'), stale ? 'error' : btcState.status, stale ? '报价已过时' : btcState.status === 'live' ? '实时成交' : undefined);
  $('btc-connection').title = btcState.detail;

  const configured = settings.alpacaConfigured;
  const stockItems = $('stock-items');
  const widget = $('stock-widget');
  const showNative = configured && settings.symbols.some((symbol) => quotes[symbol]);
  const sourceLink = $('stock-source');
  sourceLink.textContent = showNative ? `Alpaca ${settings.stockFeed.toUpperCase()}` : 'TradingView';
  sourceLink.href = showNative ? 'https://docs.alpaca.markets/us/docs/real-time-stock-pricing-data' : 'https://cn.tradingview.com/markets/stocks-usa/';
  $('stock-status').title = markets.us.detail;
  statusLabel($('stock-status'), markets.us.status,
    markets.us.status === 'live' ? '实时流已连接' : markets.us.status === 'error' ? '实时流待恢复' : undefined);
  $('stock-foot').textContent = configured
    ? markets.us.detail || (settings.stockFeed === 'iex' ? 'IEX 单交易所 · 异动提醒限常规交易时段' : 'SIP 综合行情 · 异动提醒限常规交易时段')
    : '展示报价 · 交易所覆盖与延迟以组件为准';
  stockItems.hidden = !showNative;
  widget.hidden = showNative;
  const signature = settings.symbols.join(',');
  if (!showNative && signature !== stockKey) {
    stockKey = signature;
    widget.src = stockWidgetUrl(settings.symbols);
  }
  if (showNative) {
    const updateKey = settings.symbols.map((ticker) => `${ticker}:${quotes[ticker]?.price}:${quotes[ticker]?.change}`).join();
    if (updateKey !== stockContentKey) {
      stockContentKey = updateKey;
      const cards = settings.symbols.map((ticker) => {
        const quote = quotes[ticker];
        const card = node('button', 'stock-mini');
        card.type = 'button';
        card.title = quote ? `成交时间 ${fullTime.format(quote.time)}` : '等待该标的成交';
        const line = node('div', 'mini-quote');
        const change = node('span', 'change');
        line.append(node('b', '', quote ? currency.format(quote.price) : '—'), change);
        putChange(change, quote?.change);
        card.append(node('span', 'symbol', ticker), line);
        card.addEventListener('click', () => selectChart(ticker));
        return card;
      });
      stockItems.replaceChildren(...cards);
    }
  }
  const available = ['BTC-USD', ...(configured ? settings.symbols : [])];
  if (available.join(',') !== chartListKey) {
    chartListKey = available.join(',');
    if (!available.includes(chartSymbol)) {
      chartSymbol = 'BTC-USD';
      chartData = undefined;
      hoverX = null;
      void loadChart();
    }
    $('chart-symbol').replaceChildren(...available.map((symbol) => new Option(symbol === 'BTC-USD' ? 'BTC / USD' : symbol, symbol)));
    $('chart-symbol').value = chartSymbol;
    $('chart-symbol').disabled = available.length <= 1;
  }
  renderChartQuote();
}

function renderChartQuote() {
  const quote = state?.quotes[chartSymbol];
  const past = chartData?.points[0]?.[1];
  const last = chartData?.points.at(-1)?.[1];
  const current = quote?.price ?? last;
  $('chart-price').textContent = current ? currency.format(current) : '—';
  putChange($('chart-move'), past && last ? (last / past - 1) * 100 : null, ' 区间');
  $('chart-source').textContent = chartSymbol === 'BTC-USD' ? 'Coinbase Exchange' : `Alpaca ${state?.settings.stockFeed.toUpperCase() ?? ''}`;
  $('chart-note').textContent = chartSymbol === 'BTC-USD' ? '时间轴使用北京时间' : '以最后一笔成交为区间终点 · 北京时间';
}

function makeBias(direction, label = '') {
  const badge = node('span', `bias ${direction}`);
  const icon = node('i', '', symbols[direction] ?? '·');
  icon.setAttribute('aria-hidden', 'true');
  badge.append(icon, document.createTextNode(label ? `${label} ${labels[direction] ?? labels.pending}` : labels[direction] ?? labels.pending));
  return badge;
}

function importance(value) {
  return node('span', `importance ${value === 'high' ? 'high' : ''}`, value === 'high' ? '高影响' : '中影响');
}

function renderEvents(force = false) {
  if (!state) return;
  const filtered = state.events.filter((event) => {
    if (highOnly && event.priority !== 'high') return false;
    const stockInScope = event.scope.includes('US') && (!event.affected?.length || event.affected.some((symbol) => state.settings.symbols.includes(symbol)));
    const btcInScope = event.scope.includes('BTC');
    if (market === 'US') return stockInScope;
    if (market === 'BTC') return btcInScope;
    return stockInScope || btcInScope;
  });
  const signature = filtered.map((event) => `${event.id}:${event.updatedAt ?? 0}:${event.sources?.length ?? 0}`).join(',');
  if (!force && signature === eventKey) return;
  eventKey = signature;
  $('event-count').textContent = `近 7 天 · ${filtered.length} 条`;
  if (!filtered.length) {
    const online = state.feeds.some((feed) => feed.status === 'ok');
    $('event-list').replaceChildren(node('div', 'empty', online ? '这组筛选下暂无符合条件的事件。' : '正在连接新闻源，稍后显示事件。'));
    return;
  }
  const cards = filtered.map((event) => {
    const row = node('button', 'event-row');
    row.type = 'button';
    row.dataset.eventId = event.id;
    const meta = node('span', 'event-meta');
    const time = node('time', '', compactDate(event.publishedAt));
    time.dateTime = new Date(event.publishedAt).toISOString();
    time.title = `北京时间 ${fullTime.format(event.publishedAt)}`;
    meta.append(importance(event.priority), node('span', 'event-source', event.sourceName), time);
    const bias = node('span', 'bias-line');
    bias.append(makeBias(event.btc, 'BTC'), makeBias(event.us, event.affected?.length ? event.affected.join('/') : '美股'));
    row.append(meta, node('strong', '', event.label), node('span', 'original-title', event.title), bias);
    return row;
  });
  const activeId = document.activeElement?.dataset.eventId;
  $('event-list').replaceChildren(...cards);
  if (activeId) {
    cards.find((card) => card.dataset.eventId === activeId)?.focus({ preventScroll: true });
  }
}

function currentEvent(id) {
  return state?.events.find((event) => event.id === id);
}

async function showEvent(id) {
  let event = currentEvent(id);
  if (!event) {
    await syncState();
    event = currentEvent(id);
  }
  if (!event) {
    showToast('事件详情已过期', '提醒记录保留摘要。');
    return;
  }
  const top = $('detail-meta');
  top.replaceChildren(importance(event.priority), node('span', '', event.sourceName), node('span', '', `· ${event.evidence}`));
  const title = node('h2', 'detail-title', event.label);
  title.id = 'event-detail-title';
  const cards = node('div', 'detail-bias');
  for (const [title, direction] of [['比特币', event.btc], [event.affected?.length ? event.affected.join(' / ') : '美股', event.us]]) {
    const card = node('div', 'detail-card');
    card.append(node('b', '', title), makeBias(direction));
    cards.append(card);
  }
  const why = node('div', 'detail-reason');
  why.append(node('b', '', event.category === 'price' ? '触发依据' : '判断依据'), node('p', '', event.reason));
  const content = $('event-detail');
  content.replaceChildren(title, node('p', 'detail-original', event.title), cards, why);
  content.append(node('p', 'detail-time', `北京时间 · 发布 ${fullTime.format(event.publishedAt)} · 雷达发现 ${fullTime.format(event.detectedAt)}`));
  if (event.link) {
    const links = node('div', 'detail-links');
    const entries = [{ name: `查看原文 · ${event.sourceName}`, link: event.link }, ...(event.sources ?? [])];
    for (const entry of entries) {
      const link = node('a', '', entry.name);
      link.href = entry.link;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      links.append(link);
    }
    content.append(links);
  }
  const dialog = $('event-dialog');
  dialog.setAttribute('aria-labelledby', title.id);
  if (!dialog.open) dialog.showModal();
}

function renderAlerts() {
  const signature = state.alerts.map((alert) => alert.id).join(',');
  if (signature === alertsKey) return;
  alertsKey = signature;
  const rows = state.alerts.map((alert) => {
    const row = node('button', 'alert-history-row');
    row.type = 'button';
    row.dataset.eventId = alert.eventId;
    const time = node('time', '', shortDate.format(alert.at));
    time.dateTime = new Date(alert.at).toISOString();
    row.append(time, node('b', '', alert.title), node('span', '', alert.summary));
    return row;
  });
  $('alerts-list').replaceChildren(...(rows.length ? rows : [node('div', 'empty', '暂无提醒')]));
}

function renderSources() {
  const signature = state.feeds.map(({ checkedAt, status }) => `${checkedAt}:${status}`).join();
  if (signature === sourceKey) return;
  sourceKey = signature;
  const count = state.feeds.filter((source) => source.status === 'ok').length;
  $('source-overall').textContent = `${count} / ${state.feeds.length} 路新闻源在线`;
  const rows = state.feeds.map((source) => {
    const row = node('div', 'source-item');
    const label = node('div');
    label.append(node('strong', '', source.name), node('small', '', source.area));
    const dot = node('span', 'dot-label');
    dot.append(node('i'), node('span'));
    statusLabel(dot, source.status, source.status === 'ok' ? `${source.interval} 秒轮询` : source.status === 'error' ? '暂不可用' : '检查中');
    row.title = source.detail || (source.okAt ? `最近检查 ${fullTime.format(source.okAt)}` : '等待首次检查');
    row.append(label, dot);
    return row;
  });
  const note = node('div', 'source-item');
  const label = node('div');
  label.append(node('strong', '', '新闻到达时间'), node('small', '', '受发布时间与缓存影响'));
  note.append(label);
  $('sources').replaceChildren(...rows, note);
}

function paint() {
  if (!state) return;
  renderMarkets();
  renderEvents();
  renderAlerts();
  renderSources();
}

async function syncState() {
  try {
    const response = await fetch('/api/state', { cache: 'no-store' });
    if (!response.ok) throw new Error('后台尚未启动');
    const data = await response.json();
    token = data.token;
    state = data;
    setConnection(true);
    renderEvents(true);
    paint();
  } catch {
    setConnection(false);
  }
}

function showToast(title, message, id) {
  const card = node('button', 'toast');
  card.type = 'button';
  card.append(node('strong', '', title), node('span', '', message));
  card.addEventListener('click', () => {
    card.remove();
    if (id) void showEvent(id);
  });
  $('toasts').prepend(card);
  setTimeout(() => card.remove(), id ? 12_000 : 6500);
}

const stream = new EventSource('/api/stream');
stream.addEventListener('open', () => {
  const needsToken = !connected || !token;
  setConnection(true);
  if (needsToken) void syncState();
});
stream.addEventListener('error', () => setConnection(false));
stream.addEventListener('snapshot', ({ data }) => {
  const next = JSON.parse(data);
  const feedStateChanged = next.feeds.some((feed, index) => feed.status !== state?.feeds[index]?.status);
  state = next;
  if (feedStateChanged && !state.events.length) renderEvents(true);
  paint();
});
stream.addEventListener('alert', ({ data }) => {
  const alert = JSON.parse(data);
  showToast(alert.title, alert.summary, alert.eventId);
});

function getSurface(canvas) {
  const width = Math.floor(canvas.clientWidth);
  const height = Math.floor(canvas.clientHeight);
  if (!width || !height) return null;
  const density = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(width * density) || canvas.height !== Math.round(height * density)) {
    canvas.width = Math.round(width * density);
    canvas.height = Math.round(height * density);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(density, 0, 0, density, 0, 0);
  ctx.clearRect(0, 0, width, height);
  return { ctx, width, height };
}

function drawSparkline() {
  const surface = getSurface($('sparkline'));
  if (!surface || sparkData.length < 2) return;
  const { ctx, width, height } = surface;
  const values = sparkData.map(([, value]) => value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const spread = max - min || 1;
  const points = values.map((value, index) => [1 + (width - 2) * index / (values.length - 1), height - 4 - (height - 9) * (value - min) / spread]);
  const color = values.at(-1) >= values[0] ? '#59dcb0' : '#ff929e';
  ctx.beginPath();
  points.forEach(([x, y], index) => index ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.4;
  ctx.stroke();
  ctx.lineTo(points.at(-1)[0], height);
  ctx.lineTo(points[0][0], height);
  ctx.closePath();
  const fill = ctx.createLinearGradient(0, 1, 0, height);
  fill.addColorStop(0, color + '41');
  fill.addColorStop(1, color + '00');
  ctx.fillStyle = fill;
  ctx.fill();
}

function drawChart() {
  const surface = getSurface($('price-chart'));
  const points = chartData?.points ?? [];
  const empty = $('chart-empty');
  const tooltip = $('chart-tip');
  if (!surface || points.length < 2) {
    empty.hidden = false;
    empty.textContent = chartData ? '该时间段的成交历史不足。' : '正在读取成交历史';
    tooltip.hidden = true;
    return;
  }
  empty.hidden = true;
  const { ctx, width, height } = surface;
  const values = points.map(([, price]) => price);
  const low = Math.min(...values);
  const high = Math.max(...values);
  const padding = Math.max((high - low) * .12, low * .0009);
  const bottomPrice = low - padding;
  const topPrice = high + padding;
  const left = width > 500 ? 74 : 61;
  const right = width - 9;
  const top = 15;
  const bottom = height - 26;
  const elapsed = Math.max(chartData.latest - chartData.earliest, 1);
  const xAt = (time) => left + (right - left) * (time - chartData.earliest) / elapsed;
  const yAt = (price) => bottom - (bottom - top) * (price - bottomPrice) / (topPrice - bottomPrice);

  ctx.font = '11px ui-monospace, SFMono-Regular, monospace';
  ctx.fillStyle = '#a2b0c6';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 1;
  for (let index = 0; index < 6; index++) {
    const ratio = index / 5;
    const y = Math.round(top + ratio * (bottom - top)) + .5;
    const price = topPrice - ratio * (topPrice - bottomPrice);
    ctx.strokeStyle = '#26344a';
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
    ctx.stroke();
    ctx.fillText((price >= 1000 ? axisInteger : axisCurrency).format(price), left - 9, y);
  }
  const divisions = width > 530 ? 6 : 4;
  for (let index = 0; index <= divisions; index++) {
    const ratio = index / divisions;
    const x = Math.round(left + ratio * (right - left)) + .5;
    ctx.strokeStyle = '#202c41';
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, bottom);
    ctx.stroke();
    ctx.textAlign = index === 0 ? 'left' : index === divisions ? 'right' : 'center';
    ctx.fillText(chartTime.format(chartData.earliest + ratio * elapsed), x, bottom + 15);
  }

  ctx.beginPath();
  points.forEach(([time, price], index) => index ? ctx.lineTo(xAt(time), yAt(price)) : ctx.moveTo(xAt(time), yAt(price)));
  const fill = ctx.createLinearGradient(0, top, 0, bottom);
  fill.addColorStop(0, '#658cfe59');
  fill.addColorStop(1, '#658cfe09');
  ctx.save();
  ctx.lineTo(xAt(points.at(-1)[0]), bottom);
  ctx.lineTo(xAt(points[0][0]), bottom);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.restore();
  ctx.beginPath();
  points.forEach(([time, price], index) => index ? ctx.lineTo(xAt(time), yAt(price)) : ctx.moveTo(xAt(time), yAt(price)));
  ctx.lineWidth = 1.8;
  ctx.lineJoin = 'round';
  ctx.strokeStyle = '#87a8ff';
  ctx.stroke();

  let chartPoint = points.at(-1);
  if (hoverX !== null && hoverX >= left && hoverX <= right) {
    const targetTime = chartData.earliest + (hoverX - left) / (right - left) * elapsed;
    chartPoint = points.reduce((best, current) => Math.abs(current[0] - targetTime) < Math.abs(best[0] - targetTime) ? current : best);
  }
  const [x, y] = [xAt(chartPoint[0]), yAt(chartPoint[1])];
  ctx.beginPath();
  ctx.arc(x, y, 3.5, 0, 2 * Math.PI);
  ctx.fillStyle = '#abc0ff';
  ctx.fill();
  if (hoverX === null || hoverX < left || hoverX > right) {
    tooltip.hidden = true;
    return;
  }
  ctx.setLineDash([3, 4]);
  ctx.lineWidth = 1;
  ctx.strokeStyle = '#8297bd';
  ctx.beginPath();
  ctx.moveTo(x, top);
  ctx.lineTo(x, bottom);
  ctx.stroke();
  ctx.setLineDash([]);
  tooltip.hidden = false;
  tooltip.querySelector('time').dateTime = new Date(chartPoint[0]).toISOString();
  tooltip.querySelector('time').textContent = shortDate.format(chartPoint[0]);
  tooltip.querySelector('b').textContent = currency.format(chartPoint[1]);
  const leftPos = Math.max(left, Math.min(right - tooltip.offsetWidth, x + 12));
  tooltip.style.left = `${leftPos}px`;
  tooltip.style.top = `${Math.max(12, y - 56)}px`;
}

async function loadChart() {
  const version = ++requestVersion;
  const symbol = chartSymbol;
  const range = hours;
  const query = new URLSearchParams({ symbol, hours: range });
  try {
    const response = await fetch(`/api/chart?${query}`, { cache: 'no-store' });
    if (!response.ok) return;
    const data = await response.json();
    if (version !== requestVersion) return;
    chartData = data;
    if (symbol === 'BTC-USD' && range >= 4 && data.points.length) {
      const cutoff = data.latest - 4 * 60 * 60_000;
      sparkData = data.points.filter(([time]) => time >= cutoff);
      drawSparkline();
    }
    drawChart();
    renderChartQuote();
  } catch {
    // The chart retains its last quote history during reconnects.
  }
}

function selectChart(symbol) {
  if (symbol === chartSymbol) return;
  chartSymbol = symbol;
  $('chart-symbol').value = symbol;
  chartData = undefined;
  hoverX = null;
  renderChartQuote();
  drawChart();
  void loadChart();
}

new ResizeObserver(() => { drawChart(); drawSparkline(); }).observe($('chart-area'));
new ResizeObserver(drawSparkline).observe($('sparkline'));
$('price-chart').addEventListener('pointermove', (event) => { hoverX = event.offsetX; drawChart(); });
$('price-chart').addEventListener('pointerleave', () => { hoverX = null; drawChart(); });
$('chart-symbol').addEventListener('change', (event) => selectChart(event.target.value));
$('ranges').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-hours]');
  if (!button || hours === Number(button.dataset.hours)) return;
  hours = Number(button.dataset.hours);
  for (const item of $('ranges').querySelectorAll('button')) item.setAttribute('aria-pressed', String(item === button));
  chartData = undefined;
  hoverX = null;
  drawChart();
  void loadChart();
});
void loadChart();
setInterval(() => { if (!document.hidden) void loadChart(); }, 4000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) void loadChart(); });

$('priority-filter').addEventListener('click', () => {
  highOnly = !highOnly;
  $('priority-filter').setAttribute('aria-pressed', String(highOnly));
  renderEvents(true);
});
$('event-tabs').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-market]');
  if (!button) return;
  market = button.dataset.market;
  for (const item of $('event-tabs').querySelectorAll('button')) item.setAttribute('aria-pressed', String(item === button));
  $('event-list').scrollTop = 0;
  renderEvents(true);
});
for (const container of [$('event-list'), $('alerts-list')]) {
  container.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-event-id]');
    if (button) void showEvent(button.dataset.eventId);
  });
}

const form = $('settings-form');
function formMessage(value, error = false) {
  const el = $('form-message');
  el.textContent = value;
  el.classList.toggle('error', error);
}

async function post(path, payload = {}) {
  if (!token) await syncState();
  const response = await fetch(path, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-radar-token': token ?? '' },
    body: JSON.stringify(payload),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? '操作未完成。');
  return data;
}

async function openSettings(focusStocks = false) {
  if (!state) await syncState();
  if (!state) {
    showToast('本机后台未连通', '请打开「启动盯盘.command」重连。');
    return;
  }
  const { settings } = state;
  const controls = form.elements;
  controls.symbols.value = settings.symbols.join(', ');
  controls.native.checked = settings.native;
  controls.native.disabled = !settings.nativeSupported;
  controls.sound.checked = settings.sound;
  controls.priority.value = settings.priority;
  controls.btcAlert.value = settings.btcAlert;
  controls.usAlert.value = settings.usAlert;
  controls.stockFeed.value = settings.stockFeed;
  controls.keyId.value = '';
  controls.secretKey.value = '';
  controls.removeKeys.checked = false;
  $('remove-keys').hidden = !settings.alpacaConfigured;
  $('alpaca-state').textContent = settings.alpacaConfigured ? '已保存密钥' : '可选';
  $('alpaca-panel').open = focusStocks;
  $('stop-button').textContent = '停止后台监控';
  delete $('stop-button').dataset.confirm;
  formMessage('');
  const dialog = $('settings-dialog');
  if (!dialog.open) dialog.showModal();
  if (focusStocks) $('alpaca-panel').scrollIntoView({ block: 'nearest' });
}
$('open-settings').addEventListener('click', () => void openSettings());
$('stock-settings').addEventListener('click', () => void openSettings(true));

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const controls = form.elements;
  const payload = {
    symbols: controls.symbols.value.split(/[,，\s]+/).filter(Boolean),
    native: controls.native.checked, sound: controls.sound.checked,
    priority: controls.priority.value, btcAlert: controls.btcAlert.valueAsNumber, usAlert: controls.usAlert.valueAsNumber,
    stockFeed: controls.stockFeed.value, keyId: controls.keyId.value.trim(), secretKey: controls.secretKey.value.trim(),
    removeKeys: controls.removeKeys.checked,
  };
  $('save-button').disabled = true;
  try {
    const data = await post('/api/settings', payload);
    state = { ...state, settings: data.settings };
    form.elements.keyId.value = '';
    form.elements.secretKey.value = '';
    $('settings-dialog').close();
    paint();
    showToast('设置已保存', '后台监控已应用新设置。');
  } catch (error) {
    formMessage(error.message, true);
  } finally {
    $('save-button').disabled = false;
  }
});

$('test-button').addEventListener('click', async () => {
  $('test-button').disabled = true;
  try {
    const result = await post('/api/test');
    const message = result.native ? '已向 macOS 提交一条测试通知。' : result.supported ? 'macOS 未接受通知请求。' : '网页内提醒已触发。';
    formMessage(message, result.supported && !result.native);
    showToast('测试提醒', message);
  } catch (error) {
    formMessage(error.message, true);
  } finally {
    $('test-button').disabled = false;
  }
});

$('stop-button').addEventListener('click', async () => {
  if (!$('stop-button').dataset.confirm) {
    $('stop-button').dataset.confirm = 'true';
    $('stop-button').textContent = '确认停止';
    return;
  }
  try {
    await post('/api/stop');
    $('settings-dialog').close();
    stream.close();
    setConnection(false);
  } catch (error) {
    formMessage(error.message, true);
  }
});

for (const button of document.querySelectorAll('[data-close]')) {
  button.addEventListener('click', () => $(button.dataset.close).close());
}
$('settings-dialog').addEventListener('close', () => {
  form.elements.keyId.value = '';
  form.elements.secretKey.value = '';
});
void syncState();
