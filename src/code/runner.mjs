// code 模式的受控程序执行器。
// 后端只能是以下三种之一（ExamServer 构造时校验，未知取值直接报错而不是悄悄退回无隔离后端）：
//   - plain：普通子进程，**不是沙箱**（isolation_level = trusted_local），仅限本机受信任的开发实验。
//   - node-permission（本机，需 Node >= 23 的稳定权限模型）：`node --permission --allow-fs-read=<工作区> --allow-fs-write=<工作区>`
//     → 文件系统仅限工作区；无子进程、无 worker、无 addon、无网络（--permission 下默认禁止 net）。
//     这仍不是操作系统级沙箱（进程可读环境变量、受 CPU/内存配额限制的方式有限），因此标记 isolation_level = "process_permission_model"。
//   - docker（需 Docker 守护进程）：--network none --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit --memory --cpus，工作区以卷挂载。
//     隔离级别 "container"。仓库内 Dockerfile 仅为参考：本版本交付时未实机运行过 docker 后端（见 docs/verification.md），
//     describe() 用 verified_note 如实说明，报告不把它计入"已验证执行"的隔离。
// 考生程序通过工作区内的 .rpc/ 目录调用标准工具（见 sdk/index.mjs），不持有令牌、不走网络。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { RequestError } from '../core/run.mjs';

const MAX_OUTPUT_BYTES = 1_048_576;

export class CodeRunner {
  constructor({ mode = 'node-permission', dockerImage = 'motabench-code:local', log = () => {}, platform = process.platform }) {
    this.mode = mode;
    this.dockerImage = dockerImage;
    this.log = log;
    this.platform = platform;
    this.nodeVersion = process.version;
  }

  describe(run) {
    const backend = run.env.codeBackend || this.mode;
    const platformVerified = this.platform === 'win32';
    if (backend === 'docker') {
      return {
        label: 'docker 容器', isolation_level: 'container', backend, sandboxed: true, verified: false,
        verified_note: 'docker 后端在本版本交付中未实机运行过；下列约束来自 docker run 参数声明，未经本项目测试验证。',
        enforced: ['--network none（无网络，含本机回环）', '--read-only 根文件系统 + 工作区卷可写', '--cap-drop ALL --security-opt no-new-privileges', `--memory ${run.budgets.profile.code_memory_mb}m --pids-limit 64`, '--cpus 1（CPU 配额）', '墙钟超时'],
        not_enforced: ['GPU/其他设备未显式屏蔽（依赖默认 runc 设备白名单）'],
      };
    }
    if (backend === 'node-permission') {
      return {
        label: 'Node 权限模型（本机受信任执行）', isolation_level: 'process_permission_model', backend, sandboxed: false,
        verified: platformVerified, verified_note: platformVerified ? '本版本在 Windows 上由 selftest 与 tests/e2e/isolation.test.mjs 实测。' : '本版本未在该平台上实测（仅在 Windows 验证）。',
        enforced: ['文件系统读写仅限本局工作区', '禁止子进程/worker/addon/inspector', '禁止网络（含本机回环）', `V8 堆上限 ${run.budgets.profile.code_memory_mb}MB（不是进程 RSS 上限）`, '墙钟超时'],
        not_enforced: ['操作系统级 CPU 时间配额（仅墙钟超时）', '进程 RSS/线程数等资源限制', '环境变量可见性（已传入最小化环境，但进程可读取自身环境）'],
      };
    }
    // plain：普通子进程不是沙箱。标记 trusted_local —— 只用于本机受信任的开发实验，成绩不得与正式条件混排
    return {
      label: '普通子进程（无隔离，trusted_local）', isolation_level: 'trusted_local', backend, sandboxed: false,
      verified: false, verified_note: 'plain 后端没有任何隔离，不存在可验证的隔离项。',
      enforced: ['墙钟超时'], not_enforced: ['文件系统', '网络', '子进程', 'CPU/内存'],
      warning: 'plain 后端不是沙箱：仅限本机受信任的开发实验，不得用于正式测评',
    };
  }

  async run({ run, body }) {
    const ws = run.workspaceDir;
    const profile = run.budgets.profile;
    const backend = run.env.codeBackend || this.mode;
    const script = typeof body.script === 'string' ? body.script : 'main.mjs';
    const scriptAbs = path.normalize(path.join(ws, script));
    if (!scriptAbs.startsWith(ws + path.sep) || !fs.existsSync(scriptAbs)) {
      throw new RequestError(400, 'invalid_arguments', `script "${script}" must be an existing file inside the run workspace`, { workspace: 'runs/<run_id>/workspace' });
    }
    const args = Array.isArray(body.args) ? body.args.filter((a) => typeof a === 'string').slice(0, 64) : [];
    const rpcDir = path.join(ws, '.rpc');
    fs.rmSync(rpcDir, { recursive: true, force: true });
    fs.mkdirSync(rpcDir, { recursive: true });
    fs.writeFileSync(path.join(ws, 'input.json'), JSON.stringify({ input: body.input ?? null, objective: run.objective, mode: run.mode, input_index: run.inputIndex, state_version: run.stateVersion, observation: body.include_observation ? await run.page.observation({}) : undefined }, null, 2));
    fs.rmSync(path.join(ws, 'output.json'), { force: true });

    const timeoutMs = (profile.code_wall_time_sec_per_run || 120) * 1000;
    const memMb = profile.code_memory_mb || 1024;
    const t0 = Date.now();
    const rpcCalls = [];
    const rpcAllowed = { observation: 'observation', damage: 'damage', simulate: 'simulate', release_branch: 'release_branch', session: 'session', capabilities: 'capabilities' };

    const handleRpc = async (file) => {
      let msg;
      try { msg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return; }
      if (!msg || msg.__motabench_rpc !== 1) return;
      run.budgets.counters.rpc_calls = (run.budgets.counters.rpc_calls || 0) + 1;
      let result; let error = null;
      try {
        if (!(msg.tool in rpcAllowed)) throw new RequestError(403, 'forbidden', `tool "${msg.tool}" is not callable from code`);
        if (msg.tool === 'observation') result = await run.getObservationLocked({ requestId: `rpc:${run.inputIndex}:${msg.id}` });
        else if (msg.tool === 'session') result = run.rpcSession();
        else if (msg.tool === 'capabilities') result = { tools: Object.keys(rpcAllowed), note: '代码中只能调用标准工具与观测；动作必须由 Agent 通过 HTTP 提交' };
        else result = await run.toolLocked(msg.tool, msg.args || {}, `rpc:${run.inputIndex}:${msg.id}`); // 已持有本局队列锁
      } catch (e) {
        error = { code: e.code || 'error', message: e.message, details: e.details || null };
      }
      rpcCalls.push({ tool: msg.tool, error: error ? error.code : null });
      const resFile = path.join(rpcDir, `res-${msg.id}.json`);
      fs.writeFileSync(resFile + '.tmp', JSON.stringify(error ? { id: msg.id, error } : { id: msg.id, result }));
      fs.renameSync(resFile + '.tmp', resFile);
      try { fs.unlinkSync(file); } catch (e) { /* ignore */ }
    };

    // RPC 轮询器
    let polling = true;
    const pollLoop = (async () => {
      while (polling) {
        try {
          for (const f of fs.readdirSync(rpcDir)) if (f.startsWith('req-') && f.endsWith('.json') && !f.endsWith('.tmp')) await handleRpc(path.join(rpcDir, f));
        } catch (e) { /* ignore */ }
        await new Promise((r) => setTimeout(r, 10));
      }
    })();

    const child = await this.spawnChild({ backend, ws, script, scriptAbs, args, memMb, run });
    let stdout = ''; let stderr = '';
    let killed = false;
    const timer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (d) => { if (stdout.length < MAX_OUTPUT_BYTES) stdout += d.toString(); });
    child.stderr.on('data', (d) => { if (stderr.length < MAX_OUTPUT_BYTES) stderr += d.toString(); });
    const exit = await new Promise((resolve) => { child.on('exit', (code, signal) => resolve({ code, signal })); child.on('error', (e) => resolve({ code: null, signal: null, error: e })); });
    clearTimeout(timer);
    // 等待未完成的 RPC 处理结束后停止轮询
    polling = false;
    await pollLoop;
    // 收集仍在队列中的最后一次请求（给一个极短宽限）
    for (const f of fs.readdirSync(rpcDir)) if (f.startsWith('req-') && f.endsWith('.json')) await handleRpc(path.join(rpcDir, f));
    const wallTimeSec = (Date.now() - t0) / 1000;
    let output = null;
    try { output = JSON.parse(fs.readFileSync(path.join(ws, 'output.json'), 'utf8')); } catch (e) { output = null; }
    const status = exit.error ? 'spawn_error' : killed ? 'timeout' : exit.code === 0 ? 'ok' : 'nonzero_exit';
    const enforcement = this.describe(run);
    return {
      status,
      wall_time_sec: Math.round(wallTimeSec * 1000) / 1000,
      summary: { status, exit_code: exit.code, signal: exit.signal, wall_time_sec: Math.round(wallTimeSec * 1000) / 1000, rpc_calls: rpcCalls.length, stdout_bytes: stdout.length, stderr_bytes: stderr.length, backend: enforcement.backend },
      enforcement,
      response: {
        status, exit_code: exit.code, signal: exit.signal, wall_time_sec: Math.round(wallTimeSec * 1000) / 1000,
        stdout: stdout.slice(0, 20000), stdout_truncated: stdout.length > 20000,
        stderr: stderr.slice(0, 20000), stderr_truncated: stderr.length > 20000,
        output, rpc_calls: rpcCalls, enforcement,
        resources: { cpu_time_sec: null, max_rss_mb: null, status: 'unavailable', note: backend === 'docker' ? '容器 cgroup 统计未采集' : '本机后端不采集子进程 CPU/RSS' },
      },
    };
  }

  spawnChild({ backend, ws, script, scriptAbs, args, memMb, run }) {
    return new Promise((resolve, reject) => {
      const env = { MOTABENCH_WORKSPACE: ws, MOTABENCH_INPUT_FILE: path.join(ws, 'input.json'), MOTABENCH_OUTPUT_FILE: path.join(ws, 'output.json'), MOTABENCH_RPC_TIMEOUT_MS: '60000' };
      let child;
      if (backend === 'docker') {
        const rel = script;
        const dockerArgs = ['run', '--rm', '--network', 'none', '--read-only', '--tmpfs', '/tmp:rw,size=64m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
          '--pids-limit', '64', `--memory=${memMb}m`, '--cpus=1', '-v', `${ws}:/work:rw`, '-w', '/work', '-e', 'MOTABENCH_WORKSPACE=/work', '-e', 'MOTABENCH_INPUT_FILE=/work/input.json', '-e', 'MOTABENCH_OUTPUT_FILE=/work/output.json',
          this.dockerImage, 'node', '--max-old-space-size=' + memMb, rel, ...args];
        child = spawn('docker', dockerArgs, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } });
      } else if (backend === 'node-permission') {
        const nodeArgs = ['--permission', `--allow-fs-read=${ws}`, `--allow-fs-write=${ws}`, `--max-old-space-size=${memMb}`, scriptAbs, ...args];
        child = spawn(process.execPath, nodeArgs, { cwd: ws, stdio: ['ignore', 'pipe', 'pipe'], env });
      } else {
        child = spawn(process.execPath, [scriptAbs, ...args], { cwd: ws, stdio: ['ignore', 'pipe', 'pipe'], env });
      }
      child.on('spawn', () => resolve(child));
      child.on('error', (e) => { void run; reject(e); });
    });
  }
}
