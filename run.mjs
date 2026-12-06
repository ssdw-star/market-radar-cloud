import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { dataDir, origin, port, root } from './local.mjs';

const args = process.argv.slice(2);
const command = args.find((arg) => !arg.startsWith('--')) ?? 'start';
const noOpen = args.includes('--no-open');

async function get(path) {
  try {
    const response = await fetch(origin + path, { signal: AbortSignal.timeout(600) });
    return response.ok ? await response.json() : undefined;
  } catch {
    return undefined;
  }
}
async function isRunning() {
  return (await get('/api/health'))?.name === 'market-radar';
}
function openDashboard() {
  console.log(`盯盘雷达运行中 · ${origin}`);
  if (noOpen || process.platform !== 'darwin') return;
  const opening = spawn('/usr/bin/open', [origin], { stdio: 'ignore' });
  opening.on('error', () => console.log('请在浏览器中打开上述地址。'));
}

async function start() {
  if (typeof WebSocket === 'undefined') throw new Error('请使用支持内建 WebSocket 的 Node.js 22 或更新版本。');
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('本机端口无效。');
  if (await isRunning()) {
    openDashboard();
    return;
  }
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const logPath = join(dataDir, 'radar.log');
  const log = openSync(logPath, 'a', 0o600);
  const server = spawn(process.execPath, [join(root, 'server.mjs')], {
    cwd: root, detached: true, stdio: ['ignore', log, log],
  });
  closeSync(log);
  let failure;
  server.on('error', (error) => { failure = error; });
  server.unref();
  for (let attempt = 0; attempt < 28; attempt += 1) {
    if (failure) throw failure;
    if (await isRunning()) {
      openDashboard();
      return;
    }
    if (server.exitCode !== null) break;
    await wait(175);
  }
  throw new Error(`启动未完成。日志位于 ${logPath}`);
}
async function stop() {
  if (!(await isRunning())) {
    console.log('盯盘雷达当前已停止。');
    return;
  }
  const state = await get('/api/state');
  if (!state?.token) throw new Error('未取得后台控制令牌。');
  const response = await fetch(origin + '/api/stop', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', 'x-radar-token': state.token },
    body: '{}', signal: AbortSignal.timeout(1500),
  });
  if (!response.ok) throw new Error('后台停止请求未成功。');
  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (!(await isRunning())) {
      console.log('盯盘雷达已停止。');
      return;
    }
    await wait(160);
  }
  throw new Error('后台仍在响应。');
}

try {
  if (command === 'start') await start();
  else if (command === 'stop') await stop();
  else if (command === 'status') console.log(await isRunning() ? `盯盘雷达运行中 · ${origin}` : '盯盘雷达当前已停止。');
  else throw new Error('可用命令为 start、stop、status。');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
