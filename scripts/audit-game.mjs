#!/usr/bin/env node
// 阶段 A 审计工具：核对页面实际执行的压缩文件与仓库内可读源码是否等价，并记录真实加载入口。
// 输出：docs/audit/game-source-audit.json
// 说明：页面通过 main.js 的 useCompress=true 加载 libs/*.min.js 与 libs/floors.min.js；
//       本脚本用 α-改名规范化后的 AST 逐语句比较两者，只有完全一致的语句才记为 equivalent。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalProgram } from './lib/ast-canonicalize.mjs';
import { GAME_DIR, loadGameLock } from '../src/lib/gametree.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'docs', 'audit');
const lock = loadGameLock();
const read = (rel) => fs.readFileSync(path.join(GAME_DIR, rel), 'utf8');

const mainJs = read('main.js');
const indexHtml = read('index.html');
const useCompress = /this\.useCompress\s*=\s*(true|false)/.exec(mainJs)?.[1] === 'true';
const gameVersion = /this\.version\s*=\s*"([^"]+)"/.exec(mainJs)?.[1] ?? null;
const loadList = /this\.loadList\s*=\s*\[([^\]]*)\]/.exec(mainJs)?.[1]
  .split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean);
const floorIdsBlock = /this\.floorIds\s*=\s*\[([\s\S]*?)\];/.exec(mainJs)?.[1] ?? '';
const floorIds = [...floorIdsBlock.matchAll(/["']([A-Za-z0-9_]+)["']/g)].map((m) => m[1]);

function firstDiff(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return { position: i, source: a.slice(Math.max(0, i - 60), i + 60), min: b.slice(Math.max(0, i - 60), i + 60) };
  }
  return a.length === b.length ? null : { position: n, source: a.slice(n, n + 60), min: b.slice(n, n + 60) };
}

function compareStatements(sourceText, minText) {
  const source = canonicalProgram(sourceText);
  const min = canonicalProgram(minText);
  // 顶层语句按顺序一一对应；分别尝试同序与"压缩文件缺少尾部语句"的情况
  const matched = [];
  const mismatched = [];
  const count = Math.max(source.length, min.length);
  for (let i = 0; i < count; i++) {
    const s = source[i];
    const m = min[i];
    if (s && m && s.canonical === m.canonical) matched.push(s.label);
    else mismatched.push({ index: i, label: s?.label ?? m?.label, missingIn: s ? (m ? null : 'min') : 'source', diff: s && m ? firstDiff(s.canonical, m.canonical) : null });
  }
  return { source_statements: source.length, min_statements: min.length, matched: matched.length, mismatched };
}

const modules = loadList.filter((n) => n !== 'core').concat(['core']);
const known = JSON.parse(fs.readFileSync(path.join(root, 'configs', 'known-min-differences.json'), 'utf8'));
const knownSet = new Set(known.differences.map((d) => `${d.file}::${d.label}`));
const report = {
  schema: 'motabench.game-source-audit/1',
  generated_at: new Date().toISOString(),
  upstream: { repo: lock.repo, commit: lock.commit, git_tree: lock.git_tree, tree_sha256: lock.tree_sha256 },
  entry: {
    html: 'index.html',
    html_script_tags: [...indexHtml.matchAll(/<script[^>]*src=['"]([^'"]+)['"]/g)].map((m) => m[1]),
    main_js: 'main.js',
    useCompress,
    game_version: gameVersion,
    loadList,
    floorIds,
    executed_modules: useCompress ? loadList.map((n) => `libs/${n}.min.js`) : loadList.map((n) => `libs/${n}.js`),
    executed_floors: useCompress ? ['libs/floors.min.js'] : floorIds.map((f) => `libs/floors/${f}.js`),
  },
  files: {},
  equivalence: {},
  known_differences: known.differences,
  summary: { units_total: modules.length + 1, units_fully_equivalent: 0, units_with_known_differences: 0, undocumented_differences: 0, status: 'fail' },
};

for (const rel of ['index.html', 'main.js', 'styles.css', ...report.entry.executed_modules, ...report.entry.executed_floors, 'libs/thirdparty/mid.min.js']) {
  report.files[rel] = lock.files[rel] ?? null;
}

function recordUnit(file, comparedWith, res) {
  const undocumented = res.mismatched.filter((m) => !knownSet.has(`${file}::${m.label}`));
  const knownDiffs = res.mismatched.filter((m) => knownSet.has(`${file}::${m.label}`));
  const status = undocumented.length === 0 ? (knownDiffs.length === 0 ? 'equivalent' : 'equivalent_except_known') : 'different';
  report.equivalence[file] = { compared_with: comparedWith, ...res, status, undocumented_mismatched: undocumented, known_mismatched: knownDiffs.map((m) => m.label) };
  if (status === 'equivalent') report.summary.units_fully_equivalent += 1;
  else if (status === 'equivalent_except_known') report.summary.units_with_known_differences += 1;
  else report.summary.undocumented_differences += 1;
  return status;
}

for (const name of modules) {
  const src = read(`libs/${name}.js`);
  const min = read(`libs/${name}.min.js`);
  recordUnit(`libs/${name}.js`, `libs/${name}.min.js`, compareStatements(src, min));
}
{
  // floors.min.js = 各楼层文件按 main.floorIds 顺序拼接；sample*.js 不在 floorIds 中，不加载
  const src = floorIds.map((f) => read(`libs/floors/${f}.js`)).join('\n');
  const min = read('libs/floors.min.js');
  const res = compareStatements(src, min);
  const file = 'libs/floors/*.js (floorIds order)';
  recordUnit(file, 'libs/floors.min.js', res);
  report.equivalence[file].unloaded_floor_files = fs.readdirSync(path.join(GAME_DIR, 'libs', 'floors')).filter((f) => f.endsWith('.js') && !floorIds.includes(f.slice(0, -3)));
}
report.summary.status = report.summary.undocumented_differences === 0 ? 'pass' : 'fail';

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'game-source-audit.json'), JSON.stringify(report, null, 2) + '\n');

console.log(`useCompress=${useCompress} version=${gameVersion}`);
for (const [file, r] of Object.entries(report.equivalence)) {
  console.log(`${r.status.padEnd(24)} ${file} -> ${r.compared_with} (${r.matched}/${r.source_statements} statements)`);
  for (const bad of [...r.known_mismatched.map((l) => ({ label: l, known: true })), ...r.undocumented_mismatched.map((m) => ({ ...m, known: false }))].slice(0, 8)) {
    console.log(`    ${bad.known ? '[known]' : '[NEW]   '} #${bad.index ?? ''} ${bad.label}`);
    if (bad.diff) console.log(`      src: ${bad.diff.source}\n      min: ${bad.diff.min}`);
  }
}
console.log(`summary: ${JSON.stringify(report.summary)}`);
console.log(`report: ${path.join(outDir, 'game-source-audit.json')}`);
process.exit(report.summary.status === 'pass' ? 0 : 1);
