// 控制方专用的游戏资源静态服务。
// - 只提供 vendor/magic-tower 下的文件（锁定哈希校验过的第三方资源）
// - 监听 127.0.0.1 随机端口，并要求随机路径前缀；该服务绝不暴露给考生协议
// - 对原版的成绩上传 /games/upload.php 返回 404 并计数（考试环境不向外发送任何数据）
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { GAME_DIR } from '../lib/gametree.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.mid': 'audio/midi', '.midi': 'audio/midi', '.wav': 'audio/wav',
  '.animate': 'application/octet-stream', '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
};

export async function startGameServer() {
  const prefix = `/g-${randomBytes(16).toString('hex')}`;
  const stats = { requests: 0, blocked_uploads: 0, not_found: 0, blocked_no_prefix: 0, bytes: 0 };
  const blockedUploadPaths = [];

  const server = http.createServer((req, res) => {
    stats.requests++;
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/games/upload.php' || url.pathname.endsWith('/games/upload.php')) {
      stats.blocked_uploads++;
      blockedUploadPaths.push({ t: new Date().toISOString(), path: url.pathname, method: req.method });
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('motabench: outbound game uploads are disabled');
      return;
    }
    if (!url.pathname.startsWith(prefix + '/')) {
      stats.blocked_no_prefix++;
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    const rel = decodeURIComponent(url.pathname.slice(prefix.length + 1));
    const abs = path.normalize(path.join(GAME_DIR, rel));
    if (!abs.startsWith(GAME_DIR + path.sep) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      stats.not_found++;
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    const data = fs.readFileSync(abs);
    stats.bytes += data.length;
    res.writeHead(200, {
      'content-type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-store',
      'content-length': data.length,
    });
    res.end(data);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}${prefix}`,
    gameUrl: `http://127.0.0.1:${port}${prefix}/index.html`,
    stats,
    blockedUploadPaths,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
