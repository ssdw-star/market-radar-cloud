import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = dirname(fileURLToPath(import.meta.url));
export const dataDir = resolve(process.env.RADAR_DATA_DIR ||
  (basename(dirname(root)) === 'outputs' ? join(root, '..', '..', 'work', 'market-radar') : join(root, '.market-radar')));
export const port = Number(process.env.RADAR_PORT || 18456);
export const host = `127.0.0.1:${port}`;
export const origin = `http://${host}`;
