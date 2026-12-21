// 测试用临时目录：登记到当前测试的 after 钩子，测试结束后自动删除（避免每跑一次测试就在系统临时目录里留下垃圾）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
