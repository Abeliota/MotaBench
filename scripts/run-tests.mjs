// 测试入口：node scripts/run-tests.mjs unit|e2e|all [--grep PATTERN]
// 显式枚举测试文件后交给 node:test（e2e 需要串行：每个文件都会启动浏览器与引擎）。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const which = process.argv[2] || 'unit';
const grep = process.argv.includes('--grep') ? process.argv[process.argv.indexOf('--grep') + 1] : null;
const listFiles = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).map((f) => path.join(dir, f)) : []);
const files = [...(which === 'unit' || which === 'all' ? listFiles(path.join(ROOT, 'tests', 'unit')) : []), ...(which === 'e2e' || which === 'all' ? listFiles(path.join(ROOT, 'tests', 'e2e')) : [])];
if (!files.length) { console.error(`no test files for "${which}"`); process.exit(2); }
const args = ['--test', '--test-concurrency=1', '--test-timeout=600000'];
if (grep) args.push('--test-name-pattern', grep);
const r = spawnSync(process.execPath, [...args, ...files], { stdio: 'inherit', cwd: ROOT, env: process.env });
process.exit(r.status ?? 1);
