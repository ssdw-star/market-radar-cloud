import { createHash } from 'node:crypto';

export const directions = {
  up: '偏利多',
  down: '偏利空',
  mixed: '多空交织',
  flat: '关联较弱',
  pending: '待判断',
};

const companies = {
  AAPL: /\b(?:apple|aapl)\b/i,
  AMD: /\b(?:amd|advanced micro devices)\b/i,
  AMZN: /\b(?:amazon|amzn)\b/i,
  BRK: /\bberkshire hathaway\b/i,
  COIN: /\bcoinbase\b/i,
  DJT: /\btrump media\b/i,
  GOOGL: /\b(?:alphabet|google|googl)\b/i,
  META: /\b(?:meta platforms|meta (?:stock|posts|reports|shares|earnings|raises|cuts|beats|misses|faces|signs|receives|secures|launches))\b/i,
  MSFT: /\b(?:microsoft|msft)\b/i,
  MSTR: /\b(?:microstrategy|mstr|strategy(?:’s|'s) stock)\b/i,
  NVDA: /\b(?:nvidia|nvda|jensen huang)\b/i,
  PLTR: /\b(?:palantir|pltr)\b/i,
  TSLA: /\b(?:tesla|tsla)\b/i,
};

const btc = /\b(?:bitcoin|btc|spot bitcoin)\b/i;
const exchange = /\b(?:coinbase|binance|kraken|okx|bybit|bitfinex|gemini|crypto exchange|crypto lender)\b/i;
const crypto = /\b(?:bitcoin|btc|cryptocurrency|crypto|digital assets?|stablecoins?|defi|ethereum|ether)\b/i;
const fed = /\b(?:fomc|federal reserve|the fed|fed(?:'s|’s)?|federal funds)\b/i;
const nonUS = /\b(?:euro ?zone|euro area|european central bank|ecb|u\.k\.|uk|britain|bank of england|bank of japan|boj|india's central bank|china's cpi|japan's inflation|canadian inflation|australia's inflation)\b/i;
const preview = /\b(?:will|could|might|may|expected to|set to|odds (?:of|that)|preview|what to expect|what to watch|forecasts?|bets? on|ahead of|speculation|rumou?rs?|unconfirmed|reportedly weighs)\b/i;
const recap = /\b(?:last (?:month|year|week)|in retrospect|year in review|looking back)\b/i;

function signal(category, label, priority, scope, btcBias, usBias, reason, evidence = '规则研判', affected = []) {
  return { category, label, priority, scope, btc: btcBias, us: usBias, reason, evidence, affected };
}

function endsWithNoFirmDirection(heading) {
  return /\?\s*$/.test(heading) || /^(?:why|how|what|opinion|analysis|editorial|watch)\b/i.test(heading);
}

function headlineAmount(heading) {
  const amount = heading.match(/\$\s*([\d,.]+)\s*(million|billion|[mb])\b/i);
  if (!amount) return 0;
  return Number(amount[1].replaceAll(',', '')) * (amount[2][0].toLowerCase() === 'm' ? 1_000_000 : 1_000_000_000);
}

function surprise(text) {
  if (/\b(?:as |widely |broadly |largely )expected\b|\bin line with (?:market )?(?:expectations?|estimates?|forecasts?)\b|\bfully priced in\b/i.test(text)) return 'priced';
  if (/\b(?:higher|hotter|stronger|firmer|faster) than expected\b|\b(?:tops?|above|exceeds?|beat[s]?) (?:market |economists'? |consensus )?(?:expectations?|estimates?|forecasts?|consensus)\b/i.test(text)) return 'hot';
  if (/\b(?:lower|cooler|softer|weaker|slower) than expected\b|\b(?:below|miss(?:es|ed)?) (?:market |economists'? |consensus )?(?:expectations?|estimates?|forecasts?|consensus)\b/i.test(text)) return 'cool';
  const hot = /\b(?:above|higher|hotter|tops?|exceeds?) (?:the )?(?:market |consensus )?(?:expectation|forecast|estimate|consensus)/i.test(text);
  const cool = /\b(?:below|lower|cooler|under|misses) (?:the )?(?:market |consensus )?(?:expectation|forecast|estimate|consensus)/i.test(text);
  return hot && cool ? 'mixed' : hot ? 'hot' : cool ? 'cool' : null;
}

function inflationPairs(text) {
  const pairs = [...text.matchAll(/(-?\d+(?:\.\d+)?)\s*(?:%|percent)\s*(?:,?\s*(?:versus|vs\.?|compared with))\s*(?:an?\s+)?(?:expect(?:ed|ation of)\s+|(?:economists?'?|analysts?'?|the market)\s+(?:had\s+)?expected\s+)?(-?\d+(?:\.\d+)?)\s*(?:%|percent)\s*(?:(?:consensus|expected|estimate|forecast|est\.?)\b)?/gi)];
  return pairs.filter(([match]) => /\b(?:expected|expectation|consensus|estimate|forecast|est)\b/i.test(match)).map(([, actual, expected]) =>
    Number(actual) > Number(expected) ? 'hot' : Number(actual) < Number(expected) ? 'cool' : 'priced');
}

export function classify(item, symbols = []) {
  const head = item.title.replace(/[‘’]/g, "'");
  const body = item.summary.replace(/[‘’]/g, "'");
  const primary = item.source === 'fed' || item.source.startsWith('bls');
  const confirmedHeadline = !preview.test(head) && !endsWithNoFirmDirection(head);
  const shock = /\b(?:unexpected(?:ly)?|surpris(?:e|ing|ed)|more than expected|larger than expected|unanticipated)\b/i;
  const watching = symbols.filter((symbol) => {
    const root = symbol.split('.')[0];
    const ticker = symbol.replaceAll('.', '\\.');
    const tickerInContext = new RegExp(`(?:\\$${ticker}\\b|\\(${ticker}\\)|\\b${ticker} (?:shares|stock|earnings)\\b)`);
    return Boolean((companies[symbol] ?? companies[root])?.test(head) || tickerInContext.test(head));
  });

  if (fed.test(head) && (
    /\b(?:FOMC statement|interest rates?|federal funds rate|rate decision|rate (?:cut|hike)|hold(?:s|ing)? rates|policy rate|keeps? rates|monetary policy statement|dot plot|hawkish|dovish)\b/i.test(head)
  )) {
    if (!confirmedHeadline || /\b(?:meeting minutes|minutes of the|recap|set for|holding out)\b/i.test(head) || (!primary && recap.test(head) && !/\b(?:today|this meeting)\b/i.test(head))) {
      return null;
    }
    const action = primary ? `${head} ${body}` : head;
    const cut = /\b(?:cuts?|slashes?|lowers?|reduces?|decided to lower|decided to reduce) (?:its |the |benchmark |target range for the |key |interest |policy )*(?:rates?|federal funds rate)\b|\b(?:a surprise|an unexpected) (?:interest )?rate cut\b/i.test(action);
    const hike = /\b(?:hikes?|raises?|lifts?|increases?|decided to raise|decided to increase) (?:its |the |benchmark |target range for the |key |interest |policy )*(?:rates?|federal funds rate)\b|\b(?:a surprise|an unexpected) (?:interest )?rate hike\b/i.test(action);
    const hawkish = /\b(?:more hawkish than expected|signals? fewer rate cuts?|signals? higher rates? for longer|surprise hawkish)\b/i.test(head);
    const dovish = /\b(?:more dovish than expected|signals? more rate cuts? than expected|surprise dovish)\b/i.test(head);
    const priced = surprise(`${head}. ${body.slice(0, 280)}`) === 'priced';
    if ((cut && (hike || hawkish)) || (hike && dovish) || (hawkish && dovish)) {
      return signal('fed', '美联储政策信号出现分歧', 'high', ['BTC', 'US'], 'mixed', 'mixed', '利率动作和后续政策指引指向不同，短线影响取决于市场如何重估利率路径。');
    }
    if (hawkish || (!priced && hike && shock.test(head))) {
      return signal('fed', '美联储意外偏鹰', 'high', ['BTC', 'US'], 'down', 'down', '偏鹰指引或超预期加息可能抬高利率预期，对高波动资产和成长股估值形成压力。', '相对预期');
    }
    if (dovish || (!priced && cut && shock.test(head))) {
      return signal('fed', '美联储意外偏鸽', 'high', ['BTC', 'US'], 'up', 'up', '超预期宽松可能降低利率预期。若同时反映经济恶化，美股盈利压力可能抵消估值提振。', '相对预期');
    }
    return signal('fed', cut ? '美联储宣布降息' : hike ? '美联储宣布加息' : '美联储公布政策决定', 'high', ['BTC', 'US'], 'pending', 'pending', priced ? '报道显示结果基本符合预期。市场影响取决于政策指引和后续利率路径。' : '还需要核对会前预期和政策指引，才能判断是否构成意外。', primary ? '官方发布' : '需核对预期');
  }

  if (!nonUS.test(head) && confirmedHeadline && !/\b(?:inflation expectations|forecast|fears|political|inflation report this week)\b/i.test(head)) {
    const inflation = /\b(?:CPI|PCE|consumer price index|personal consumption expenditures|inflation)\b/i.test(head);
    const release = /\b(?:rises?|rose|rose by|increases?|falls?|fell|drops?|slows?|cools?|heats?|runs?|jumps?|surges?|ticks?|eases?|comes? in|hit[s]?|stays?|holds?|gains?|grew|growth|unchanged|inflation rate|hotter|cooler|higher|lower)\b/i.test(head);
    if (inflation && (primary || release)) {
      const title = /\bPCE\b|personal consumption expenditures/i.test(head) ? '美国 PCE 通胀数据' : '美国 CPI／通胀数据';
      const mixed = /\b(?:core|headline)\b/i.test(head) && /\b(?:but|while|even as|mixed)\b/i.test(`${head} ${body}`);
      const text = `${head}. ${body.split(/(?<=[.!?])\s/).slice(0, 2).join(' ')}`;
      const paired = /\b(?:hotter|cooler|higher|lower) than expected\b/ig;
      const comparisons = [...text.matchAll(paired)].map(([word]) => /hotter|higher/i.test(word) ? 'hot' : 'cool');
      comparisons.push(...inflationPairs(text));
      const directions = new Set(comparisons.filter((value) => value !== 'priced'));
      const result = mixed || directions.size > 1 ? 'mixed' : [...directions][0] ?? surprise(head) ?? surprise(text) ?? comparisons[0];
      const direction = ({ hot: 'down', cool: 'up', mixed: 'mixed' })[result] ?? 'pending';
      const reasons = {
        hot: '通胀高于报道中的一致预期，可能抬高利率预期，给 BTC 和成长股估值带来压力。',
        cool: '通胀低于报道中的一致预期，可能缓和利率压力，对 BTC 和成长股估值有利。',
        mixed: '细分指标或报道表述存在分歧，需要分别核对核心和总体通胀。',
        priced: '通胀基本符合报道中的预期，后续影响取决于细项和利率定价变化。',
      };
      return signal('inflation', title, 'high', ['BTC', 'US'], direction, direction, reasons[result] ?? '已识别通胀发布，等待同口径的市场预期。', direction === 'up' || direction === 'down' ? '相对预期' : primary ? '官方发布' : '需核对预期');
    }
    const measuredJobs = /\b(?:nonfarm payrolls?|jobs report|employment situation|payrolls?|unemployment rate|adds? [\d,.]+(?:k|,\d+)? jobs|loses? [\d,.]+(?:k|,\d+)? jobs)\b/i.test(head);
    const quantifiedJobs = /\bjobs? market\b/i.test(head) && /\b[\d,]+ (?:drop|gain|jump|increase)\b/i.test(head) && (fed.test(head) || /\b(?:U\.S\.|United States)\b/i.test(head));
    if (quantifiedJobs || (measuredJobs && (primary || /\b(?:grows?|growth|rises?|falls?|increases?|slows?|cools?|loses?|losing|adds?|added|lost|surprise|misses?|disappoints?|stronger|weaker|beats?|fell|rose|report shows|comes? in)\b/i.test(head)))) {
      return signal('jobs', '美国就业数据', 'high', ['BTC', 'US'], 'mixed', 'mixed', '就业改变利率预期，也影响增长和企业盈利预期。需结合非农、失业率及薪资分项判断。', primary ? '官方发布' : '双向传导');
    }
  }

  const tariff = /\b(?:tariffs?|trade war|import duties)\b/i.test(head) && /\b(?:u\.s\.|us|united states|trump|white house|supreme court|china|european union|eu)\b/i.test(head);
  if (tariff && confirmedHeadline) {
    if (/\b(?:pauses?|suspends?|rolls? back|removes?|cuts?|reduces?|lifts?|strikes? down|struck down|blocks?|overturns?)\s+(?:[\w%-]+\s+){0,5}(?:tariffs?|import duties)\b/i.test(head)) {
      return signal('trade', '关税约束出现缓和', 'high', ['BTC', 'US'], 'up', 'up', '贸易不确定性下降可能改善风险偏好，影响范围取决于政策覆盖和执行日期。');
    }
    if (/\b(?:imposes?|announces?|raises?|hikes?|slaps?|enacts?|upholds?)\s+(?:[\w%-]+\s+){0,5}(?:tariffs?|import duties)\b/i.test(head)
      && !/\b(?:delay|exemption|relief|waiver|truce|pause|cuts?)\b/i.test(head)) {
      return signal('trade', '关税或贸易摩擦升级', 'high', ['BTC', 'US'], 'down', 'down', '新增或上调关税可能压低风险偏好，同时增加企业成本与通胀不确定性。');
    }
  }

  if (btc.test(head) && /\b(?:etfs?|exchange.traded funds?|ibit|fbtc|gbtc)\b/i.test(head)) {
    const inflow = /\b(?:net inflows?|inflows?|net subscriptions?|influx)\b/i.test(head);
    const outflow = /\b(?:net outflows?|outflows?|redemptions?|sheds?|withdrawals?)\b/i.test(head);
    const approve = /\b(?:approves?|approved|approval|greenlights?|clears?)\b/i.test(head) && !/\b(?:files?|seeks?|awaits?|approval process|pending|delay)\b/i.test(head);
    const reject = /\b(?:rejects?|rejected|denies|denied|blocks?)\b/i.test(head);
    const largeFlow = headlineAmount(head) >= 500_000_000 || /\brecord(?:.breaking)? (?:net )?(?:inflows?|outflows?|redemptions?)\b/i.test(head);
    if (confirmedHeadline && ((inflow && !outflow) || (approve && !reject && !outflow))) {
      return signal('etf', approve ? '比特币 ETF 获批' : '比特币 ETF 资金流入', approve || largeFlow ? 'high' : 'medium', ['BTC'], 'up', 'flat', '资金流入或投资渠道扩张通常支持 BTC 需求。单日流向仍可能反转。');
    }
    if (confirmedHeadline && ((outflow && !inflow) || (reject && !approve))) {
      return signal('etf', reject ? '比特币 ETF 申请受阻' : '比特币 ETF 资金流出', reject || largeFlow ? 'high' : 'medium', ['BTC'], 'down', 'flat', '赎回或准入受阻可能削弱边际需求。仍需核对统计范围和后续资金流向。');
    }
    if (inflow || outflow || approve || reject) {
      return signal('etf', '比特币 ETF 出现资金或审批信号', 'medium', ['BTC'], inflow && outflow ? 'mixed' : 'pending', 'flat', '还需要核对整体净流向或审批结果。', '需核对细节');
    }
  }

  if ((btc.test(head) || exchange.test(head)) && /\b(?:margin call|forced (?:sale|selling)|mass liquidations?|liquidation wave|liquidates? (?:its |\$)|halts? (?:all )?withdrawals?|freezes? withdrawals?|insolvenc(?:y|ies)|files? for bankruptcy|bankrupt)\b/i.test(head)) {
    return signal('stress', '加密市场出现流动性压力', /withdrawals?|insolvenc|bankrupt|mass liquidations?/i.test(head) ? 'high' : 'medium', watching.length ? ['BTC', 'US'] : ['BTC'], confirmedHeadline ? 'down' : 'pending', watching.length && confirmedHeadline ? 'down' : 'flat', confirmedHeadline ? '保证金压力、强平或提现受限可能增加被动卖盘和波动。涉及的美股影响限于相关公司。' : '消息仍在发展，需确认是否出现实际强平、破产或提现限制。', '规则研判', watching);
  }

  if ((btc.test(head) || exchange.test(head)) && /\b(?:hacked|hit by (?:a |\$)|loses? \$[\d.]+ ?(?:m|b|million|billion) to|breach|funds stolen|suffers? (?:a |an )?(?:hack|exploit|breach))\b/i.test(head) && !/\b(?:impersonat|fraudster|customer scam|passwords|hypothetical|quantum threat|vulnerability|charged with)\w*/i.test(head)) {
    return signal('security', '加密市场安全事件', 'high', ['BTC'], confirmedHeadline ? 'down' : 'pending', 'flat', '安全事件可能影响资金信任。需核对损失规模、涉及平台及提现状态。', confirmedHeadline ? '源头报道' : '消息待核实');
  }

  if ((crypto.test(head) || exchange.test(head)) && /\b(?:sec|occ|cftc|fincen|senate|congress|regulator|regulatory|trust bank|ban|license|licence|court)\b/i.test(head)) {
    if (confirmedHeadline && /\b(?:approves?|approved|approval|grants?|passes?|signs into law|awards?|issues? a license|greenlights?)\b/i.test(head) && !/\b(?:against|ban|blocks?|prohibition|files?|awaits?|penalty)\b/i.test(head)) {
      return signal('crypto-policy', '加密业务取得监管许可或进展', 'medium', ['BTC'], 'up', 'flat', '合规渠道扩张可能改善市场信心。许可若带有条件，仍需观察实际落地。');
    }
    if (confirmedHeadline && /\b(?:bans?|blocks?|rejects?|cracks? down|shuts? down|lawsuit|sues|charges?|suspends?)\b/i.test(head) && !/\b(?:delay|lifts?|rescinds?|challenges?|impersonat|fraudster|cleared)\w*/i.test(head)) {
      return signal('crypto-policy', '加密市场面临监管约束', 'medium', ['BTC'], 'down', 'flat', '新增监管约束可能降低相关业务的交易便利和市场风险偏好。');
    }
  }

  if (btc.test(head) && confirmedHeadline && /\b(?:trades?|falls?|sinks?|drops?|plunges?) below\s+\$[\d,]+\b/i.test(head)
    && /\b(?:in half|crash(?:es|ed)?|sell.off|lowest (?:since|in)|plung(?:e|es|ed)|liquidations?)\b/i.test(head)) {
    return signal('crypto-market', '比特币出现显著抛压', 'medium', ['BTC'], 'down', 'flat', '报道显示价格明显承压。下跌原因和后续方向需结合成交和新增消息验证。', '已报道的价格变化');
  }

  if (watching.length && confirmedHeadline) {
    const tag = watching.join(' / ');
    if (/\b(?:delays? (?:filing|(?:its )?(?:10-K|10-Q))|accounting irregularities|restates?|accounting probe|federal investigation|sec investigat(?:es|ion)|criminal charges|export ban|production halt)\b/i.test(head)) {
      return signal('company', `${tag} 出现经营或披露风险`, 'high', ['US'], 'flat', 'down', '财务披露或经营受限会增加相关企业的不确定性。影响主要集中于相关个股。', '个股事件', watching);
    }
    const earnings = /\b(?:earnings|revenue|eps|profit|quarterly|guidance|outlook|forecast|sales)\b/i.test(head);
    const upGuide = /\b(?:raises?|lifts?|boosts?|increases?) (?:its |full.year |annual |revenue |earnings |quarterly )*(?:guidance|outlook|forecast)\b/i.test(head);
    const downGuide = /\b(?:cuts?|lowers?|withdraws?|slashes?|reduces?) (?:its |full.year |annual |revenue |earnings |quarterly )*(?:guidance|outlook|forecast)\b/i.test(head);
    const beats = /\b(?:beats?|tops?|above|exceeds?) (?:wall street'?s? |analysts'? |profit |earnings |revenue )?(?:expectations?|estimates?|consensus|forecasts?)\b|\bbetter than expected\b/i.test(head);
    const misses = /\b(?:misses?|below|falls short of) (?:wall street'?s? |analysts'? |profit |earnings |revenue )?(?:expectations?|estimates?|consensus|forecasts?)\b|\bworse than expected\b/i.test(head);
    if (earnings && (upGuide || downGuide || beats || misses || /\b(?:reports?|posts?|results?)\b/i.test(head))) {
      const positive = upGuide || beats;
      const negative = downGuide || misses;
      const direction = positive && negative ? 'mixed' : positive ? 'up' : negative ? 'down' : 'pending';
      return signal('earnings', `${tag} 财报或业绩指引`, 'high', ['US'], 'flat', direction, '关注实际业绩与一致预期的差异，以及管理层对未来盈利的指引。方向对应相关个股。', direction === 'pending' ? '需核对预期' : '财报或指引', watching);
    }
    if (/\b(?:congressional testimony|lawmakers|closed.hearing|sec scrutiny|exec(?:utive)? departs|resigns?|removes? (?:its )?ceo|key customer)\b/i.test(head)) {
      return signal('company', `${tag} 出现公司动态`, 'medium', ['US'], 'flat', 'pending', '已识别重要公司动态，需确认它对收入、成本或经营安排的影响。', '个股事件', watching);
    }
  }
  return null;
}

const entities = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘',
  rdquo: '”', ldquo: '“', mdash: '—', ndash: '–', hellip: '…',
};
function decode(value) {
  return value.replace(/&(#(?:x[\da-f]+|\d+)|[a-z]+);/gi, (whole, code) => {
    if (!code.startsWith('#')) return entities[code.toLowerCase()] ?? whole;
    const point = code[1]?.toLowerCase() === 'x' ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1));
    return point >= 32 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : '';
  });
}
function plain(value) {
  return decode(value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1'))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tag(xml, name) {
  return xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, 'i'))?.[1] ?? '';
}
function articleLink(text, feedUrl) {
  try {
    const link = new URL(text, feedUrl);
    if (!/^https?:$/.test(link.protocol) || link.username || link.password) return null;
    link.hash = '';
    for (const key of [...link.searchParams.keys()]) {
      if (/^(utm_|cmpid|ocid|mod$|__source|source$|cid$)/i.test(key)) link.searchParams.delete(key);
    }
    return link.href;
  } catch {
    return null;
  }
}

export function parseFeed(xml, feed) {
  const cleanXml = xml.replace(/<!--[^]*?-->/g, '');
  if (!/<(?:rss|feed|rdf:RDF)\b/i.test(cleanXml)) throw new Error('返回内容不是 RSS');
  return [...cleanXml.matchAll(/<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi)]
    .slice(0, 45)
    .flatMap(([, format, content]) => {
      const title = plain(tag(content, 'title')).slice(0, 240);
      const rawLink = plain(tag(content, 'link')) || plain(content.match(/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\/?\s*>/i)?.[1] ?? '');
      const publishedAt = Date.parse(plain(tag(content, 'pubDate') || tag(content, 'published') || tag(content, 'updated') || tag(content, 'dc:date')));
      const link = rawLink && articleLink(rawLink, feed.url);
      if (!title || !link || !Number.isFinite(publishedAt)) return [];
      const summary = plain(tag(content, 'description') || tag(content, 'summary')).slice(0, 600);
      const id = createHash('sha256').update(link).digest('hex').slice(0, 20);
      return [{ id, source: feed.id, sourceName: feed.name, title, link, summary, publishedAt }];
    });
}

const tokenStop = new Set('the and that from with about onto after before says said this these over under more report reports has have its for into per than amid around near expects their'.split(' '));
function headlineTokens(title) {
  return new Set(title.toLowerCase().replace(/’/g, "'").match(/[a-z]{3,}|\d+(?:\.\d+)?/g)?.filter((word) => !tokenStop.has(word)) ?? []);
}
export function sameEvent(left, right) {
  if (left.id === right.id || left.title.trim().toLowerCase() === right.title.trim().toLowerCase()) return true;
  if (left.category !== right.category || left.btc !== right.btc || left.us !== right.us || Math.abs(left.publishedAt - right.publishedAt) > 6 * 60 * 60_000) return false;
  const a = headlineTokens(left.title);
  const b = headlineTokens(right.title);
  const common = [...a].filter((word) => b.has(word)).length;
  if (left.category === 'stress' && [left, right].every((event) => /\bmargin call\b/i.test(event.title))) {
    const amount = headlineAmount(left.title);
    const subject = Object.values(companies).some((company) => company.test(left.title) && company.test(right.title));
    if (subject && amount > 0 && amount === headlineAmount(right.title)) return true;
  }
  return common >= 4 && common / new Set([...a, ...b]).size >= 0.58;
}

export const WINDOW_MINUTES = 15;
export function priceMove(samples, now, price, threshold) {
  const begin = now - WINDOW_MINUTES * 60_000;
  const reference = samples.findLast(([time]) => time <= begin);
  if (!reference || begin - reference[0] > 75_000) return null;
  const percent = (price / reference[1] - 1) * 100;
  if (Math.abs(percent) < threshold - 1e-8) return null;
  return { direction: percent > 0 ? 'up' : 'down', percent, reference: reference[1] };
}
