// MotaBench code 模式 SDK（写入考生工作区 motabench-sdk/index.mjs）。
// 通过工作区内的 .rpc/ 目录与评测器通信：程序不持有任何令牌、不使用网络；
// 工具调用由评测器代为执行并按与 HTTP 相同的口径计费。
// 用法：
//   import { client, readInput, writeOutput } from './motabench-sdk/index.mjs';
//   const input = readInput();                     // 运行请求里的 input 对象
//   const obs = await client.observation();        // 当前观测（与 HTTP 观测相同）
//   const d = await client.damage({ enemy_id: 'greenSlime' });
//   const sim = await client.simulate({ actions: [{ type: 'move', direction: 'up' }], save_branch: false });
//   writeOutput({ plan: [...] });                  // 写入 output.json（可选）
import fs from 'node:fs';
import path from 'node:path';

const WORKSPACE = process.env.MOTABENCH_WORKSPACE || process.cwd();
const RPC_DIR = path.join(WORKSPACE, '.rpc');
const INPUT_FILE = process.env.MOTABENCH_INPUT_FILE || path.join(WORKSPACE, 'input.json');
const OUTPUT_FILE = process.env.MOTABENCH_OUTPUT_FILE || path.join(WORKSPACE, 'output.json');
const RPC_TIMEOUT_MS = Number(process.env.MOTABENCH_RPC_TIMEOUT_MS || 120000);

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

let nextId = Number(process.env.MOTABENCH_RPC_ID_BASE || 0) + 1;

export function rpc(tool, args = {}) {
  const id = nextId++;
  const reqPath = path.join(RPC_DIR, `req-${id}.json`);
  const resPath = path.join(RPC_DIR, `res-${id}.json`);
  fs.writeFileSync(reqPath + '.tmp', JSON.stringify({ __motabench_rpc: 1, id, tool, args }));
  fs.renameSync(reqPath + '.tmp', reqPath);
  const deadline = Date.now() + RPC_TIMEOUT_MS;
  for (;;) {
    try {
      const raw = fs.readFileSync(resPath, 'utf8');
      const msg = JSON.parse(raw);
      try { fs.unlinkSync(resPath); fs.unlinkSync(reqPath); } catch (e) { /* 已被清理 */ }
      if (msg.error) {
        const err = new Error(`${msg.error.code}: ${msg.error.message}`);
        err.code = msg.error.code;
        err.details = msg.error.details;
        throw err;
      }
      return msg.result;
    } catch (e) {
      if (e.code && e.code !== 'ENOENT') throw e;
      if (e instanceof SyntaxError) { sleep(5); continue; }
    }
    if (Date.now() > deadline) throw new Error(`motabench rpc timeout: ${tool}`);
    sleep(5);
  }
}

export const client = {
  observation: (args = {}) => rpc('observation', args),
  damage: (args) => rpc('damage', args),
  simulate: (args) => rpc('simulate', args),
  releaseBranch: (branch_id) => rpc('release_branch', { branch_id }),
  session: () => rpc('session', {}),
  capabilities: () => rpc('capabilities', {}),
};

export function readInput() {
  try { return JSON.parse(fs.readFileSync(INPUT_FILE, 'utf8')); } catch (e) { return null; }
}
export function writeOutput(obj) {
  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(obj, null, 2));
}
