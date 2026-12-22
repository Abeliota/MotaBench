// 自助会话（当前主对话直接参试）的端到端测试：用命令行与一个自动启动的真实评测服务走完
// session start → observe/act（默认完整紧凑 JSON）→ status → 幂等重试 → abort → session show → replay → package → aggregate-packages。
// 全程不设置 MOTABENCH_URL / ADMIN_TOKEN / CANDIDATE_TOKEN：后续命令只靠本地 .motabench/session.json（这里用 MOTABENCH_SESSION_FILE 指向临时文件）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDir } from '../helpers/tmp.mjs';
import { PROJECT_ROOT } from '../../src/lib/gametree.mjs';
import { readZip } from '../../src/report/zip.mjs';

const CLI = path.join(PROJECT_ROOT, 'bin', 'motabench.mjs');

function freePort() {
  return new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
}
function runCli(args, env) {
  const e = { ...process.env, ...env };
  for (const k of ['MOTABENCH_URL', 'MOTABENCH_ADMIN_TOKEN', 'MOTABENCH_CANDIDATE_TOKEN', 'MOTABENCH_RUNS_DIR', 'MOTABENCH_PORT']) delete e[k];
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: PROJECT_ROOT, env: e, encoding: 'utf8', maxBuffer: 64 * 1048576 });
  return r;
}
const parseOut = (r) => { assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`); return JSON.parse(r.stdout); };

test('self-service session: start auto-starts the evaluator, commands use the saved session, replay + package + aggregate work', { timeout: 300000 }, async (t) => {
  const dir = tmpDir(t, 'motabench-e2e-session-');
  const port = await freePort();
  const runsDir = path.join(dir, 'runs');
  const sessionFile = path.join(dir, 'session.json');
  const env = { MOTABENCH_SESSION_FILE: sessionFile };
  let srvPid = null;
  try {
    // 1) session start：自动启动服务、创建对局、保存会话（stdout 是完整紧凑 JSON，含初始观测；令牌不打印）
    const started = parseOut(runCli(['session', 'start', '--mode', 'structured', '--objective', 'clear', '--budget-profile', 'pilot-v1', '--model', 'e2e-model', '--agent', 'e2e-agent', '--dev', '--label', 'e2e-session', '--port', String(port), '--runs-dir', runsDir], env));
    assert.ok(started.run_id);
    assert.equal(started.observation.ui.kind, 'text');
    assert.equal(started.state_version, 0);
    assert.equal(started.server, 'started');
    assert.equal(started.candidate_token, undefined, 'token must not be printed');
    assert.equal(runCli(['session', 'start'], env).status, 1, '--mode is required');
    const sess = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
    srvPid = sess.server.pid;
    assert.equal(sess.run_id, started.run_id);
    assert.equal(sess.base_url, `http://127.0.0.1:${port}`);
    assert.equal(sess.pending, null);
    assert.ok(sess.candidate_token && sess.admin_token);

    // 2) observe（没有环境变量，只读本地会话）：默认是单行完整公共 JSON
    const obs = runCli(['observe'], env);
    assert.equal(obs.status, 0, obs.stderr);
    assert.equal(obs.stdout.trimEnd().includes('\n'), false, 'default observe output is a single line');
    const o = JSON.parse(obs.stdout);
    assert.equal(o.observation.map.length, 13);
    assert.equal(o.observation.ui.kind, 'text');
    const sum = JSON.parse(runCli(['observe', '--summary'], env).stdout);
    assert.equal(sum.observation.ui.kind, 'text');
    assert.equal('map' in sum.observation, false, '--summary has no map');
    const pretty = runCli(['observe', '--pretty'], env);
    assert.ok(pretty.stdout.split('\n').length > 50);
    const pj = JSON.parse(pretty.stdout); const oj = JSON.parse(runCli(['observe'], env).stdout);
    for (const x of [pj, oj]) if (x.observation?.remaining_budget?.requests) x.observation.remaining_budget.requests = null;
    assert.deepEqual(pj, oj);
    const outFile = path.join(dir, 'obs.json');
    const saved = parseOut(runCli(['observe', '--out', outFile], env));
    assert.equal(saved.saved_to, outFile);
    assert.equal(JSON.parse(fs.readFileSync(outFile, 'utf8')).observation.map.length, 13);

    // 3) act --actions（默认完整响应 JSON，每个动作一行）：18 次确认 + 上移 + 撞黄门
    const actionsFile = path.join(dir, 'actions.json');
    fs.writeFileSync(actionsFile, JSON.stringify([...Array.from({ length: 18 }, () => ({ type: 'confirm' })), { type: 'move', direction: 'up' }, { type: 'move', direction: 'up' }]));
    const actRun = runCli(['act', '--actions', actionsFile], env);
    assert.equal(actRun.status, 0, actRun.stderr);
    const lines = actRun.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(lines.length, 20);
    assert.equal(lines.at(-1).action_result.events.some((e) => e.type === 'door_open'), true);
    assert.equal(lines.at(-1).observation.hero.loc.y, 9);
    const sess2 = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
    assert.equal(sess2.state_version, 20);
    assert.equal(sess2.pending, null);

    // 4) status（完整 JSON）
    const st = parseOut(runCli(['status'], env));
    assert.equal(st.state, 'running');
    assert.equal(st.state_version, 20);

    // 5) 明确错误：退出码 1，stderr 有错误码，会话请求日志被清掉，不执行任何输入
    const bad = runCli(['act', '--action', '{"type":"click","x":3,"y":3}'], env);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /invalid_action/);
    const badOut = JSON.parse(bad.stdout.trim().split('\n').pop());
    assert.equal(badOut.error.code, 'invalid_action');
    assert.equal(JSON.parse(fs.readFileSync(sessionFile, 'utf8')).pending, null);
    assert.equal(parseOut(runCli(['status'], env)).state_version, 20);

    // 6) 幂等：同一 request_id 再次提交不会重复执行（服务端返回首次结果 duplicate:true）
    const a1 = parseOut(runCli(['act', '--action', '{"type":"move","direction":"up"}', '--request-id', 'e2e-idem-request-0001'], env));
    assert.equal(a1.state_version, 21);
    assert.equal(a1.observation.hero.loc.y, 8);
    const a2 = parseOut(runCli(['act', '--action', '{"type":"move","direction":"up"}', '--request-id', 'e2e-idem-request-0001'], env));
    assert.equal(a2.duplicate, true);
    assert.equal(a2.state_version, 21, 'the duplicate request did not execute again');
    assert.equal(parseOut(runCli(['status'], env)).state_version, 21);

    // 7) abort（JSON），随后 session show 能看到已结束
    const ab = parseOut(runCli(['abort', '--reason', 'e2e session done'], env));
    assert.equal(ab.state, 'finished');
    assert.equal(ab.termination_reason, 'agent_abort');
    const show = JSON.parse(runCli(['session', 'show'], env).stdout);
    assert.equal(show.session.run_id, started.run_id);
    assert.equal('candidate_token' in show.session, false);
    assert.equal('admin_token' in show.session, false);
    assert.equal(show.live.state, 'finished');
    assert.equal(show.live.termination.reason, 'agent_abort');

    // 8) 回放（服务端、全新浏览器上下文）：21 个原子输入逐步一致，终局快照一致
    const rep = JSON.parse(runCli(['session', 'replay'], env).stdout);
    assert.equal(rep.consistent, true, JSON.stringify(rep.mismatches));
    assert.equal(rep.steps_compared, 21);
    assert.equal(rep.final_state_hash_match, true);

    // 9) 结果包（工程检查局：attempt_class=engineering_check）
    const expFile = path.join(dir, 'experiment-input.json');
    const engFile = path.join(dir, 'engineering-results.json');
    fs.writeFileSync(expFile, JSON.stringify({ model_source: 'harness-reported', context: { current_dev_main_session: true, prior_attempt_experience: false, source_code_accessible: true, source_code_actually_used_for_decisions: 'no (engineering check with fixed actions)' }, interaction: { action_batching: 'batch of fixed actions', feedback: 'full observation JSON' } }));
    fs.writeFileSync(engFile, JSON.stringify({ schema: 'motabench.engineering-results/1', executed: [{ name: 'session e2e', kind: 'e2e', result: 'pass' }], not_run: [] }));
    const pkgDir = path.join(dir, 'package');
    const pkg = parseOut(runCli(['session', 'package', '--out', pkgDir, '--experiment', expFile, '--engineering', engFile, '--attempt-class', 'engineering_check'], env));
    assert.equal(pkg.run_id, started.run_id);
    assert.equal(pkg.attempt_class, 'engineering_check');
    assert.equal(pkg.replay.consistent, true);
    assert.equal(pkg.valid_scoring_terminal_state, true);
    assert.equal(pkg.zip, `${pkgDir}.zip`.replace(/\//g, path.sep));
    for (const f of ['summary.md', 'summary.json', 'experiment.json', 'engineering-results.json', `attempts/${started.run_id}/manifest.json`, `attempts/${started.run_id}/report.json`, `attempts/${started.run_id}/trajectory.jsonl`, `attempts/${started.run_id}/state/final-snapshot.json`, `attempts/${started.run_id}/replay.json`]) assert.ok(fs.existsSync(path.join(pkgDir, f)), `package file missing: ${f}`);
    const summary = JSON.parse(fs.readFileSync(path.join(pkgDir, 'summary.json'), 'utf8'));
    assert.equal(summary.schema, 'motabench.result-package/1');
    assert.equal(summary.attempts.length, 1);
    assert.equal(summary.attempts[0].integrity.replay_verified, true);
    assert.equal(summary.attempts[0].attempt_class, 'engineering_check');
    assert.equal(summary.attempts[0].game.termination_reason, 'agent_abort');
    assert.equal(summary.experiment.condition.mode, 'structured');
    assert.equal(summary.experiment.condition.budget.max_atomic_inputs, 8000);
    assert.equal(summary.experiment.condition.condition_id.length, 64);
    assert.equal(summary.experiment.context_declarations.current_dev_main_session, true);
    assert.equal(summary.experiment.context_declarations.prior_attempt_experience, false);
    assert.equal(summary.usage.source, 'unavailable unless self-reported (POST /v1/usage)');
    const md = fs.readFileSync(path.join(pkgDir, 'summary.md'), 'utf8');
    for (const s of ['engineering_check', '终止原因', '回放']) assert.ok(md.includes(s), `summary.md mentions ${s}`);
    const zf = readZip(pkg.zip);
    assert.equal(zf.has('summary.json'), true);
    assert.equal(JSON.parse(zf.get('summary.json').toString('utf8')).attempts[0].run_id, started.run_id);
    // 包内不得出现任何令牌
    const all = [fs.readFileSync(pkg.zip).toString('latin1'), fs.readFileSync(path.join(pkgDir, 'summary.json'), 'utf8'), fs.readFileSync(path.join(pkgDir, 'experiment.json'), 'utf8')].join('\n');
    assert.equal(all.includes(sess.candidate_token), false);
    assert.equal(all.includes(sess.admin_token), false);

    // 10) 汇总结果包（目录与 zip 均可）
    const agg = runCli(['aggregate-packages', pkgDir, pkg.zip], env);
    assert.equal(agg.status, 0, agg.stderr);
    assert.ok(agg.stdout.includes(started.run_id));
    assert.ok(agg.stdout.includes('engineering_check'));
    assert.ok(agg.stdout.includes('条件'));
  } finally {
    if (srvPid) { try { process.kill(srvPid); } catch { /* already gone */ } }
  }
});
