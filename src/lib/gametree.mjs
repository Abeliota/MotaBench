// 上游游戏资源的完整性校验。
// 规范字节 = 上游提交对象中的原始 blob（LF），因此校验不依赖本机 git 的 autocrlf 设置。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const GAME_LOCK_PATH = path.join(PROJECT_ROOT, 'configs', 'game-lock.json');
export const VENDOR_DIR = path.join(PROJECT_ROOT, 'vendor');
export const GAME_DIR = path.join(VENDOR_DIR, 'magic-tower');

export function loadGameLock() {
  return JSON.parse(fs.readFileSync(GAME_LOCK_PATH, 'utf8'));
}

function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** 计算目录下所有文件（相对 POSIX 路径 + 内容 sha256）的规范化树哈希。 */
export function hashTree(dir) {
  const files = {};
  const walk = (rel) => {
    const abs = rel ? path.join(dir, rel) : dir;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(relPath);
      else if (entry.isFile()) files[relPath] = sha256File(path.join(dir, relPath));
    }
  };
  walk('');
  const h = createHash('sha256');
  for (const p of Object.keys(files).sort()) h.update(`${p}\n${files[p]}\n`);
  return { treeSha256: h.digest('hex'), files };
}

/** 校验 vendor 目录与锁定文件是否逐文件一致。 */
export function verifyGameTree(gameDir = GAME_DIR, lock = loadGameLock()) {
  const problems = { missing: [], extra: [], mismatched: [] };
  if (!fs.existsSync(gameDir)) {
    return { ok: false, ...problems, error: `game directory not found: ${gameDir}` };
  }
  const actual = hashTree(gameDir);
  for (const [p, digest] of Object.entries(lock.files)) {
    if (!(p in actual.files)) problems.missing.push(p);
    else if (actual.files[p] !== digest) problems.mismatched.push(p);
  }
  for (const p of Object.keys(actual.files)) if (!(p in lock.files)) problems.extra.push(p);
  const expected = lock.tree_sha256;
  const ok = actual.treeSha256 === expected && !problems.missing.length && !problems.extra.length && !problems.mismatched.length;
  return { ok, treeSha256: actual.treeSha256, expected, ...problems };
}

export function formatVerifyResult(result) {
  if (result.ok) return `game tree OK: ${result.treeSha256}`;
  const lines = [`game tree MISMATCH (expected ${result.expected}, got ${result.treeSha256 ?? 'n/a'})`];
  if (result.error) lines.push(`  ${result.error}`);
  for (const kind of ['missing', 'extra', 'mismatched']) {
    for (const p of result[kind].slice(0, 10)) lines.push(`  ${kind}: ${p}`);
    if (result[kind].length > 10) lines.push(`  ${kind}: ... ${result[kind].length - 10} more`);
  }
  return lines.join('\n');
}
