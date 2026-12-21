// 请求/响应 schema 校验（ajv）。schema 文件在仓库 schemas/ 下，可被任何工具直接读取。
import fs from 'node:fs';
import path from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { PROJECT_ROOT } from '../lib/gametree.mjs';

const SCHEMA_DIR = path.join(PROJECT_ROOT, 'schemas');
let ajv;
const compiled = new Map();

function getAjv() {
  if (!ajv) {
    ajv = new Ajv2020({ allErrors: true, strict: false });
    // 不引入 ajv-formats 依赖：只声明 schema 实际用到的 date-time 格式（RFC 3339）
    ajv.addFormat('date-time', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/);
  }
  return ajv;
}

function compile(file) {
  if (compiled.has(file)) return compiled.get(file);
  const schema = JSON.parse(fs.readFileSync(path.join(SCHEMA_DIR, file), 'utf8'));
  const fn = getAjv().compile(schema);
  compiled.set(file, fn);
  return fn;
}

function errorsText(errors) {
  return (errors || []).map((e) => `${e.instancePath || '/'} ${e.message}`).join('; ');
}

export const validateActionRequest = (body) => {
  const v = compile('action-request.schema.json');
  const ok = v(body);
  return { ok, errors: ok ? null : errorsText(v.errors) };
};
export const validateError = (body) => compile('error.schema.json')(body);
export const validateReport = (body) => {
  const v = compile('report.schema.json');
  const ok = v(body);
  return { ok, errors: ok ? null : errorsText(v.errors) };
};
