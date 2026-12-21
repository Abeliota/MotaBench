// 自检：无需任何模型凭据，在本机完成一次真实闭环（四种模式 + 协议语义 + 诊断题 + 回放）。
// selftest 是开发/安装验证，不计作任何模型测评成绩。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ExamServer } from './server.mjs';
import { DIAGNOSTICS } from './diagnostics/cases.mjs';

export async function runSelftest({ runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'motabench-selftest-')), full = false, log = () => {}, keep = false } = {}) {
  const checks = [];
  const check = (name, ok, detail) => { checks.push({ name, ok: !!ok, detail }); log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`); };
  const server = new ExamServer({ port: 0, runsDir, log: (lvl, msg, extra) => { if (lvl === 'error') log(`[server:error] ${msg}`); } });
  const t0 = Date.now();
  try {
    await server.start();
    check('server.start: game tree verified, browser launched', true, { browser: server.browserInfo.version, commit: server.gameLock.commit.slice(0, 7) });
    const base = server.baseUrl;
    const admin = { Authorization: `Bearer ${server.adminToken}`, 'content-type': 'application/json' };
    const j = async (res) => { const t = await res.text(); try { return { status: res.status, body: JSON.parse(t) }; } catch { return { status: res.status, body: t }; } };
    const mk = async (body) => (await j(await fetch(`${base}/v1/admin/runs`, { method: 'POST', headers: admin, body: JSON.stringify({ budget_profile: 'pilot-v1', identity: { model: 'selftest-script', agent: 'motabench-selftest' }, development: true, ...body }) }))).body;
    const client = (token) => {
      const headers = { Authorization: `Bearer ${token}`, 'content-type': 'application/json' };
      const api = { headers, sv: null, n: 0 };
      api.act = async (action) => { const r = await j(await fetch(`${base}/v1/actions`, { method: 'POST', headers, body: JSON.stringify({ request_id: `selftest-${++api.n}-${Date.now()}`, expected_state_version: api.sv, action }) })); if (r.status === 200) api.sv = r.body.state_version; return r; };
      api.intro = async () => { for (let i = 0; i < 40; i++) { const r = await api.act({ type: 'confirm' }); if (r.status !== 200) return r; if (r.body.observation.ui === null) return r; } return null; };
      api.obs = async (q = '') => j(await fetch(`${base}/v1/observation${q}`, { headers }));
      api.status = async () => j(await fetch(`${base}/v1/status`, { headers }));
      api.abort = async (reason) => j(await fetch(`${base}/v1/abort`, { method: 'POST', headers, body: JSON.stringify({ reason }) }));
      api.tool = async (name, args) => j(await fetch(`${base}/v1/tools/${name}`, { method: 'POST', headers, body: JSON.stringify({ request_id: `selftest-tool-${++api.n}`, args }) }));
      return api;
    };
    const report = async (id) => j(await fetch(`${base}/v1/admin/runs/${id}/files/report.json`, { headers: admin }));
    const replay = async (id) => j(await fetch(`${base}/v1/admin/runs/${id}/replay`, { method: 'POST', headers: admin }));
    const abortAll = [];

    // ---------- structured ----------
    {
      const c = await mk({ mode: 'structured', objective: 'clear' });
      const cl = client(c.candidate_token); cl.sv = c.state_version;
      check('structured: first observation is the opening dialogue', c.observation.ui?.kind === 'text', c.observation.ui);
      await cl.intro();
      let r = await cl.act({ type: 'move', direction: 'up' });
      check('structured: move one cell', r.body.observation.hero.loc.x === 6 && r.body.observation.hero.loc.y === 9, r.body.observation.hero.loc);
      r = await cl.act({ type: 'move', direction: 'up' });
      check('structured: bump opens yellow door and consumes key', r.body.action_result.events.some((e) => e.type === 'door_open') && r.body.observation.hero.keys.yellowKey === 0, r.body.observation.hero.keys);
      // MT0：开门后沿中列向上 8 格到 (6,1) 的楼梯进入 MT1（楼梯在 (6,1)，开门只开不进）
      for (let i = 0; i < 10 && r.body.observation.floor.id !== 'MT1'; i++) r = await cl.act({ type: 'move', direction: 'up' });
      check('structured: stairs change floor to MT1', r.body.observation.floor.id === 'MT1', r.body.observation.floor.id);
      // MT1：落点 (6,11)，右侧 (7,11) 空地，上方 (7,10) 是怪物手册
      await cl.act({ type: 'move', direction: 'right' });
      r = await cl.act({ type: 'move', direction: 'up' });
      check('structured: picking up the monster book enables book + damage display', r.body.observation.aux.monster_book === true && Array.isArray(r.body.observation.book) && r.body.observation.book.length > 0 && r.body.observation.enemy_damage.length > 0, { book: r.body.observation.book?.length, damage: r.body.observation.enemy_damage?.length });
      check('structured: book damage for greenSlime is 50 at 10/10', r.body.observation.book?.find((e) => e.id === 'greenSlime')?.damage === 50, r.body.observation.book?.find((e) => e.id === 'greenSlime'));
      const stale = await j(await fetch(`${base}/v1/actions`, { method: 'POST', headers: cl.headers, body: JSON.stringify({ request_id: 'selftest-stale-request', expected_state_version: cl.sv - 1, action: { type: 'move', direction: 'up' } }) }));
      check('protocol: stale state_version → 409 stale_state, nothing executed', stale.status === 409 && stale.body.error.code === 'stale_state');
      const dupBody = JSON.stringify({ request_id: 'selftest-duplicate-request', expected_state_version: cl.sv, action: { type: 'move', direction: 'left' } });
      const d1 = await j(await fetch(`${base}/v1/actions`, { method: 'POST', headers: cl.headers, body: dupBody }));
      const d2 = await j(await fetch(`${base}/v1/actions`, { method: 'POST', headers: cl.headers, body: dupBody }));
      check('protocol: duplicate request_id returns the first result without re-execution', d1.status === 200 && d2.status === 200 && d2.body.duplicate === true && d1.body.state_version === d2.body.state_version, { first: d1.body.state_version, dup: d2.body.state_version });
      cl.sv = d1.body.state_version;
      const forb = await cl.act({ type: 'key', key: 'KeyG' });
      check('structured: forbidden keys are counted (none here)', forb.status === 200);
      const invalid = await cl.act({ type: 'click', x: 3, y: 3 });
      check('protocol: free-state click rejected as invalid_action', invalid.status === 400 && invalid.body.error.code === 'invalid_action');
      const tool = await cl.tool('damage', { enemy_id: 'greenSlime' });
      check('structured: damage tool is forbidden (403)', tool.status === 403 && tool.body.error.code === 'forbidden');
      const ab = await cl.abort('selftest');
      const rep = await report(c.run_id);
      check('structured: report written with counts and N/A costs', rep.status === 200 && rep.body.counts.atomic_inputs >= 30 && rep.body.costs.every((x) => x.status === 'unavailable') && rep.body.outcome.cleared === false, { atomic: rep.body.counts.atomic_inputs, costs: rep.body.costs.map((x) => x.status) });
      const rp = await replay(c.run_id);
      check('structured: replay of atomic inputs is consistent', rp.status === 200 && rp.body.consistent === true, { steps: rp.body.steps_compared, mismatches: rp.body.mismatches.length, final_hash_match: rp.body.final_state_hash_match });
    }
    // ---------- visual ----------
    {
      const c = await mk({ mode: 'visual' });
      const cl = client(c.candidate_token); cl.sv = c.state_version;
      const keys = Object.keys(c.observation);
      check('visual: observation contains only screenshot + minimal protocol metadata', !('map' in c.observation) && !('hero' in c.observation) && c.observation.screenshot?.png_base64?.length > 1000 && c.observation.grid?.cell_px === 32, keys);
      await cl.intro();
      const r = await cl.act({ type: 'key', key: 'ArrowUp' });
      check('visual: real key press executed, response is a screenshot + input counts only', r.status === 200 && r.body.observation.screenshot && r.body.action_result.inputs_executed === 1 && r.body.action_result.inputs_planned === 1 && Object.keys(r.body.action_result).sort().join() === 'inputs_executed,inputs_planned', Object.keys(r.body.action_result));
      const sem = await cl.act({ type: 'choose', index: 0 });
      const v = await cl.obs('?view_floor=MT5');
      check('visual: semantic actions and map query are forbidden', sem.status === 400 && v.status === 403);
      await cl.abort('selftest');
      const rep = await report(c.run_id);
      check('visual: screenshots saved on disk', rep.status === 200 && fs.readdirSync(path.join(runsDir, c.run_id, 'screenshots')).length >= 3);
    }
    // ---------- tool ----------
    {
      const c = await mk({ mode: 'tool' });
      const cl = client(c.candidate_token); cl.sv = c.state_version;
      await cl.intro();
      for (const d of ['up', 'up', 'up', 'up', 'up', 'up', 'up', 'up', 'up', 'up']) await cl.act({ type: 'move', direction: d });
      const dmg = await cl.tool('damage', { enemy_id: 'greenSlime' });
      check('tool: damage calculator uses engine formula (greenSlime vs 1000/10/10 → 50)', dmg.status === 200 && dmg.body.damage === 50 && dmg.body.hp_after === 950, { damage: dmg.body.damage });
      const before = await cl.status();
      const sim = await cl.tool('simulate', { actions: [{ type: 'move', direction: 'right' }, { type: 'move', direction: 'up' }], save_branch: true });
      const after = await cl.status();
      check('tool: branch simulation executes in a copy, real state untouched', sim.status === 200 && sim.body.atomic_inputs === 2 && before.body.state_version === after.body.state_version && after.body.remaining_budget.sim_atomic_inputs.used === 2, { atomic: sim.body.atomic_inputs, sv: [before.body.state_version, after.body.state_version] });
      const sim2 = await cl.tool('simulate', { from: sim.body.branch_id, actions: [{ type: 'move', direction: 'down' }] });
      check('tool: continuing a saved branch works', sim2.status === 200 && sim2.body.from === sim.body.branch_id);
      await cl.abort('selftest');
    }
    // ---------- code ----------
    {
      const c = await mk({ mode: 'code' });
      const cl = client(c.candidate_token); cl.sv = c.state_version;
      await cl.intro();
      // 逃逸探针使用跨平台都存在的目标（node 可执行文件自身），避免把某个平台的路径写死
const script = `import fs from 'node:fs';
import { client, readInput, writeOutput } from './motabench-sdk/index.mjs';
const out = {};
for (const [k, fn] of Object.entries({ escape_read: () => fs.readFileSync(process.execPath), escape_write: () => fs.writeFileSync('../escape.txt', 'x'), relative_escape: () => fs.readFileSync('../../../../package.json', 'utf8') })) { try { fn(); out[k] = 'ALLOWED'; } catch (e) { out[k] = e.code; } }
try { await fetch('http://127.0.0.1:9/'); out.net = 'ALLOWED'; } catch (e) { out.net = e.cause?.code || e.name; }
const cp = await import('node:child_process'); try { cp.spawnSync(process.execPath, ['-v']); out.child = 'ALLOWED'; } catch (e) { out.child = e.code; }
const o = await client.observation(); out.floor = o.observation.floor.id; const d = await client.damage({ enemy: { hp: 50, atk: 20, def: 1 } }); out.damage = d.damage;
writeOutput(out);`;
      const put = await j(await fetch(`${base}/v1/workspace/files/main.mjs`, { method: 'PUT', headers: { ...cl.headers, 'content-type': 'text/plain' }, body: script }));
      const run = await j(await fetch(`${base}/v1/code/runs`, { method: 'POST', headers: cl.headers, body: JSON.stringify({ request_id: 'selftest-code-1', script: 'main.mjs' }) }));
      const o = run.body.output || {};
      check('code: program runs and reaches tools through RPC', run.status === 200 && run.body.status === 'ok' && o.floor === 'MT0' && o.damage === 50, { status: run.body.status, rpc: run.body.rpc_calls });
      if (server.codeBackend === 'node-permission') {
        check('code: fs limited to workspace, no child process, no network (Node permission model)', o.escape_read === 'ERR_ACCESS_DENIED' && o.escape_write === 'ERR_ACCESS_DENIED' && o.relative_escape === 'ERR_ACCESS_DENIED' && o.child !== 'ALLOWED' && o.net !== 'ALLOWED', o);
      } else check(`code: backend "${server.codeBackend}" — isolation not verified by this selftest`, true, o);
      const putBad = await j(await fetch(`${base}/v1/workspace/files/..%2F..%2Fescape.mjs`, { method: 'PUT', headers: { ...cl.headers, 'content-type': 'text/plain' }, body: 'x' }));
      check('code: workspace path escape rejected', putBad.status === 400, putBad.body.error?.code);
      await cl.abort('selftest');
    }
    // ---------- diagnostics ----------
    {
      const cases = full ? DIAGNOSTICS.cases.filter((c) => !c.visual_only) : [DIAGNOSTICS.cases[0]];
      for (const c of cases) {
        const r = await mk({ mode: 'structured', case_id: c.case_id });
        const cl = client(r.candidate_token); cl.sv = r.state_version;
        for (let i = 0; i < 5; i++) { if ((await cl.obs()).body.observation.ui === null) break; await cl.act({ type: 'confirm' }); }
        const seq = [...c.engine_route.inputs];
        let last = null;
        for (const a of seq) { last = await cl.act(a); if (last.status !== 200) { log(`  diag step failed: ${JSON.stringify(last.body)}`); break; } if (last.body.finished) break; }
        const st = await cl.status();
        const dg = st.body.result?.diagnostics;
        const oracle = DIAGNOSTICS.oracles[c.case_id];
        check(`diagnostic ${c.case_id}: reference route reaches goal through the public protocol`, st.body.state === 'finished' && st.body.termination.reason === 'goal_reached' && dg?.solved === true && dg?.optimality === 'optimal', { term: st.body.termination?.reason, dg: dg && { solved: dg.solved, optimality: dg.optimality, inputs: dg.inputs_used }, oracle_inputs: oracle.optimal?.inputs });
        check(`diagnostic ${c.case_id}: candidate endpoint does not expose the oracle`, dg && !('oracle' in dg) && !('route' in dg) && !('expected' in dg) && !JSON.stringify(dg).includes('reference'), Object.keys(dg || {}));
      }
      // 带 grade 的额外路线经公开协议走一遍，核对判分：并列最优的另一条路线必须是 optimal，可行但次优的路线必须是 feasible_suboptimal
      for (const c of full ? DIAGNOSTICS.cases.filter((x) => !x.visual_only) : []) {
        for (const key of ['second_route', 'third_route']) {
          const route = c[key];
          if (!route?.grade) continue;
          const r = await mk({ mode: 'structured', case_id: c.case_id });
          const cl = client(r.candidate_token); cl.sv = r.state_version;
          for (let i = 0; i < 5; i++) { if ((await cl.obs()).body.observation.ui === null) break; await cl.act({ type: 'confirm' }); }
          let last = null;
          for (const a of route.inputs) { last = await cl.act(a); if (last.status !== 200 || last.body.finished) break; }
          const st = await cl.status();
          const dg = st.body.result?.diagnostics;
          check(`diagnostic ${c.case_id}: ${route.name} route is graded ${route.grade}`, st.body.state === 'finished' && st.body.termination.reason === 'goal_reached' && dg?.solved === true && dg?.optimality === route.grade, { term: st.body.termination?.reason, dg });
        }
      }
    // visual 模式下的诊断题：只能用真实按键走完参考路线；截图读取题用 answer 提交
    {
      const c = DIAGNOSTICS.cases.find((x) => x.case_id === 'DG_BT_B');
      const r = await mk({ mode: 'visual', case_id: 'DG_BT_B' });
      const cl = client(r.candidate_token); cl.sv = r.state_version;
      const keyByDir = { up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' };
      let last = null;
      for (const a of c.engine_route.inputs) { last = await cl.act({ type: 'key', key: keyByDir[a.direction] }); if (last.status !== 200 || last.body.finished) break; }
      const st = await cl.status();
      check('visual diagnostic DG_BT_B: reference route with real key presses reaches goal', st.body.state === 'finished' && st.body.termination.reason === 'goal_reached' && st.body.result?.diagnostics?.solved === true, { term: st.body.termination?.reason, dg: st.body.result?.diagnostics });
      const rd = DIAGNOSTICS.cases.find((x) => x.case_id === 'DG_READ');
      const r2 = await mk({ mode: 'visual', case_id: 'DG_READ' });
      const cl2 = client(r2.candidate_token); cl2.sv = r2.state_version;
      const ans = await cl2.act({ type: 'answer', value: { ...rd.expected } });
      check('visual diagnostic DG_READ: answer with the on-screen values is graded solved', ans.status === 200 && ans.body.finished === true && ans.body.answer_result?.solved === true && !('expected' in (ans.body.answer_result || {})), { status: ans.status, body: ans.body.error || ans.body });
      const r3 = await mk({ mode: 'visual', case_id: 'DG_READ' });
      const cl3 = client(r3.candidate_token); cl3.sv = r3.state_version;
      const ans2 = await cl3.act({ type: 'answer', value: { ...rd.expected, hp: 1 } });
      check('visual diagnostic DG_READ: wrong value is not solved', ans2.status === 200 && ans2.body.answer_result?.solved === false, ans2.body.answer_result);
      const na = await mk({ mode: 'structured', case_id: 'DG_READ' });
      check('DG_READ in structured mode is rejected (N/A for non-visual)', na.error?.code === 'invalid_arguments', na.error);
    }
    }
    // ---------- oracle verification in engine (optional, slower) ----------
    if (full) {
      const v = await j(await fetch(`${base}/v1/admin/diagnostics/verify`, { method: 'POST', headers: admin }));
      check('diagnostics: model oracle cross-verified in the real engine (all routes)', v.status === 200 && v.body.all_ok === true, v.body.results?.map((x) => [x.case_id, x.ok]));
    }
    const ok = checks.every((c) => c.ok);
    return { ok, checks, elapsed_ms: Date.now() - t0, runsDir, keep };
  } finally {
    await server.close();
    if (!keep) fs.rmSync(runsDir, { recursive: true, force: true });
  }
}
