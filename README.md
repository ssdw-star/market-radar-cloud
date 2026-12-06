# Market Radar

比特币与美股事件雷达，包含本机仪表盘和 GitHub Actions 云端监控。

- public/、server.mjs 提供 Mac 本机仪表盘。
- cloud/monitor.mjs 读取公开行情和 RSS，给事件分别打 BTC 和美股多空标签。
- .github/workflows/market-radar-cloud.yml 按 5 分钟间隔调度，实际开始时间受 GitHub 排队影响。
- signals.mjs 里是事件分类与去重规则。

在 GitHub Actions Secrets 配置 NTFY_TOPIC 后，云端首轮会发一条测试通知。重大事件提醒包含 BTC 和美股的影响方向、判断依据及原文入口。接入 ALPACA_KEY_ID 和 ALPACA_SECRET_KEY 后还可监控美股成交异动。详见 [云端监控说明](云端监控.md)。
