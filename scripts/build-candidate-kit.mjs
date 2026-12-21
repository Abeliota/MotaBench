#!/usr/bin/env node
// 生成考生启动包里的派生文件：candidate-kit/rules.md 必须与评测服务提供的公共考生说明（examples/candidate-instructions.md）完全相同。
// 修改说明后运行：node scripts/build-candidate-kit.mjs（单元测试会检查两者一致）
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from '../src/lib/gametree.mjs';

const src = path.join(PROJECT_ROOT, 'examples', 'candidate-instructions.md');
const dest = path.join(PROJECT_ROOT, 'candidate-kit', 'rules.md');
fs.copyFileSync(src, dest);
console.log(`candidate-kit/rules.md updated from examples/candidate-instructions.md (${fs.statSync(dest).size} bytes)`);
