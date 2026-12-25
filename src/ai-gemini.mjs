// 无头调用 Gemini CLI（gemini，不开对话框）：用 Google 账号登录或 GEMINI_API_KEY，key 不经过 jr-agent。
// 和 ai-claude.mjs 同一套规矩，只是 Gemini 没有对应的命令行开关，靠它自己的设置文件和规则文件做到：
// - 在一个专用的空文件夹里跑，文件夹里的 .gemini/settings.json 只管这里：内置工具只留联网搜索和打开网页，
//   不读 GEMINI.md、不带目录结构、不开技能和钩子；-e none 不加载你装的扩展
// - 系统提示用 GEMINI_SYSTEM_MD 整个换掉；规则文件（--policy）每次按设置放开或关掉联网，别的工具一律拒绝
// - 对话接本地只读查询（jot MCP），别的 MCP 一个不接（--allowed-mcp-server-names）
// - 模型想用别的工具，或者联网请求里出现像密钥的东西，立刻结束这一问
// - Gemini 会把每次对话存在 ~/.gemini/tmp 下；跑完把这一次的删掉，记录的内容不留在那里
// 看不了图：Gemini 命令行只能通过读文件的工具收图片，这里不开放，附图时在问题后面说一声。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnCli } from './ai-cli.mjs';
import { ROOT } from './config.mjs';
import { childEnv, INSTRUCTIONS, lookupEnv, recordUsage, webTripwire } from './codex.mjs';
import { parseJsonReply } from './ai-openai.mjs';
import { redact } from './redact.mjs';

const scrub = (s) => redact(String(s ?? '')).text;
const WEB_TOOLS = new Set(['google_web_search', 'web_fetch']);
const MCP_PREFIX = 'mcp_jot_';

// 所有调用共用一个文件夹：Gemini 按文件夹记“项目”，固定一个就不会每问一次在 ~/.gemini 里多一个
const workDir = () => process.env.JOT_GEMINI_WORK || path.join(os.tmpdir(), 'jr-agent-gemini');
const geminiHome = () => path.join(process.env.GEMINI_CLI_HOME || os.homedir(), '.gemini');

/** 专用文件夹里的设置。MCP 的环境变量写成 $名字，由这次的进程环境填进去，所以设置本身每次都一样 */
export function workSettings(envKeys = []) {
  return {
    tools: { core: [...WEB_TOOLS] },
    context: { fileName: '__jr_agent_no_context__.md', includeDirectoryTree: false, memoryBoundaryMarkers: [] },
    skills: { enabled: false },
    hooksConfig: { enabled: false },
    experimental: { autoMemory: false },
    mcpServers: {
      jot: {
        command: process.execPath,
        args: [path.join(ROOT, 'src', 'lookup-mcp.mjs')],
        env: Object.fromEntries(envKeys.map((k) => [k, `$${k}`])),
        trust: true,
      },
    },
  };
}

function prepareWork(envKeys) {
  const dir = workDir();
  const file = path.join(dir, '.gemini', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const want = JSON.stringify(workSettings(envKeys), null, 1);
  let cur = '';
  try {
    cur = fs.readFileSync(file, 'utf8');
  } catch {}
  if (cur !== want) {
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(tmp, want);
    fs.renameSync(tmp, file);
  }
  return fs.realpathSync(dir);
}

/** 这一次的规则：联网按设置放开或拒绝，查询工具只认 jot，别的一律拒绝（数字大的先算） */
export function policyToml({ web, mcp }) {
  const rules = [
    `[[rule]]\ntoolName = ["google_web_search", "web_fetch"]\ndecision = "${web ? 'allow' : 'deny'}"\npriority = 990\n`,
    `[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 900\ndenyMessage = "这个工具在 jr-agent 里没开放"\n`,
  ];
  if (mcp) rules.splice(1, 0, `[[rule]]\nmcpName = "jot"\ntoolName = "*"\ndecision = "allow"\npriority = 980\n`);
  return rules.join('\n');
}

/** 一次工具调用在 Codex 那边对应的事件，好复用 webTripwire（联网请求里有密钥就停） */
function asCodexItem(use) {
  const input = use.parameters || {};
  if (use.tool_name === 'google_web_search') return { type: 'web_search', action: { type: 'search', query: String(input.query || '') }, input };
  const text = String(input.prompt || input.url || '');
  return { type: 'web_search', action: { type: 'open_page', url: text.match(/https?:\/\/\S+/)?.[0] || '', pattern: text }, input };
}

/** Gemini 存在 ~/.gemini/tmp/<项目>/ 下的这次对话：只删文件名带这次会话号的，先确认那个文件夹确实是我们的 */
export function cleanupSession(work, sessionId) {
  if (!sessionId) return;
  const home = geminiHome();
  let id = path.basename(work);
  try {
    id = JSON.parse(fs.readFileSync(path.join(home, 'projects.json'), 'utf8'))?.projects?.[work] || id;
  } catch {}
  const dir = path.join(home, 'tmp', id);
  try {
    if (fs.readFileSync(path.join(dir, '.project_root'), 'utf8').trim() !== work) return;
  } catch {
    return;
  }
  const short = String(sessionId).slice(0, 8);
  const old = Date.now() - 86_400_000;
  const walk = (d, depth) => {
    let list = [];
    try {
      list = fs.readdirSync(d, { withFileTypes: true });
    } catch {}
    for (const e of list) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (depth < 3) walk(p, depth + 1);
        continue;
      }
      if (e.name === '.project_root') continue;
      // 这一次的，或者一天前没删掉的（上次被强行停掉）
      let stale = false;
      try {
        stale = fs.statSync(p).mtimeMs < old;
      } catch {}
      if (e.name.includes(short) || e.name.includes(sessionId) || stale) fs.rmSync(p, { force: true });
    }
  };
  walk(dir, 0);
}

function friendly(stderr, code) {
  const s = String(stderr || '');
  if (/auth method|authenticat|login|credentials|GEMINI_API_KEY/i.test(s)) return 'Gemini 还没登录：在终端里打一次 gemini，选用 Google 账号登录（或者设好 GEMINI_API_KEY），再回来试';
  if (/quota|RESOURCE_EXHAUSTED|429/i.test(s)) return 'Gemini 的用量到上限了，过一会儿再试，或者换个模型';
  return `Gemini 退出码 ${code}：${scrub(s.slice(-200)) || '没有结果'}`;
}

function execGemini(args, { stdin, env, timeoutMs, signal, onToolUse, work }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('已停止'), { stopped: true }));
    const child = spawnCli('gemini', args, { env, stdio: ['pipe', 'pipe', 'pipe'], cwd: work });
    let result = null;
    let sessionId = '';
    let text = '';
    let lastError = '';
    let blocked = '';
    let stopped = false;
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (ev.type === 'init') sessionId = String(ev.session_id || '');
        else if (ev.type === 'message' && ev.role === 'assistant') text = ev.delta ? text + String(ev.content || '') : String(ev.content || '');
        else if (ev.type === 'tool_use' && onToolUse && !blocked) {
          const why = onToolUse(ev);
          if (why) {
            blocked = String(why);
            child.kill('SIGKILL');
          }
        } else if (ev.type === 'error') lastError = String(ev.message || ev.error?.message || '');
        else if (ev.type === 'result') result = ev;
      }
    });
    let stderr = '';
    child.stderr.on('data', (c) => {
      stderr = (stderr + c).slice(-2000);
    });
    const onAbort = () => {
      stopped = true;
      child.kill('SIGTERM');
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try {
        cleanupSession(work, sessionId);
      } catch {}
    };
    child.on('error', (e) => {
      done();
      reject(e.code === 'ENOENT' ? new Error('找不到 gemini 命令，先装好 Gemini CLI（npm i -g @google/gemini-cli）并登录一次') : e);
    });
    child.on('close', (code) => {
      done();
      if (blocked) return reject(Object.assign(new Error(blocked), { blocked: true }));
      if (stopped) return reject(Object.assign(new Error('已停止'), { stopped: true }));
      if (timedOut) return reject(new Error(`Gemini 超时（${timeoutMs / 1000} 秒）`));
      if (!result) return reject(new Error(friendly(`${stderr}\n${lastError}`, code)));
      if (result.status !== 'success') return reject(new Error(`Gemini 出错：${scrub(String(result.error?.message || lastError || result.status || '')).slice(0, 300)}`));
      const st = result.stats || {};
      resolve({ usage: { input_tokens: st.input_tokens || 0, output_tokens: st.output_tokens || 0 }, text: text.trim() });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
}

/** 准备一次调用：系统提示和规则文件放在这次自己的临时文件夹里，跑完删掉 */
async function run({ system, prompt, images = [], model, web = false, lookupLog = null, timeoutMs, signal, onToolUse }) {
  const own = fs.mkdtempSync(path.join(os.tmpdir(), `jot-gm-${crypto.randomBytes(3).toString('hex')}-`));
  try {
    const sysFile = path.join(own, 'system.md');
    fs.writeFileSync(sysFile, system);
    const policy = path.join(own, 'policy.toml');
    fs.writeFileSync(policy, policyToml({ web, mcp: Boolean(lookupLog) }));
    const mcpEnv = lookupLog ? lookupEnv(lookupLog) : {};
    const work = prepareWork(Object.keys(lookupEnv(lookupLog || path.join(own, 'none.log'))));
    const env = {
      ...childEnv(),
      ...mcpEnv,
      GEMINI_SYSTEM_MD: sysFile,
      GEMINI_CLI_TRUST_WORKSPACE: 'true',
      GEMINI_CLI_NO_RELAUNCH: 'true', // 不让它再起一个子进程：停掉时要能一下停干净
      NO_BROWSER: 'true', // 没登录时只报错，不弹浏览器
    };
    const args = ['-o', 'stream-json', '--skip-trust', '-e', 'none', '--allowed-mcp-server-names', lookupLog ? 'jot' : 'none', '--policy', policy];
    if (model) args.push('-m', model);
    let input = scrub(prompt);
    if (images.length) input += `\n\n（附了 ${images.length} 张图，Gemini 这条路现在看不了图）`;
    return await execGemini(args, { stdin: input, env, timeoutMs, signal, onToolUse, work });
  } finally {
    fs.rmSync(own, { recursive: true, force: true });
  }
}

/** 跑一次，按 schema 返回 { data, usage, ms }；失败抛错。Gemini 命令行没有按 schema 出 JSON 的开关，靠提示词再从回答里取 */
export async function runGeminiJson({ prompt, schema, model, images = [], timeoutMs = 180_000 }) {
  const system = `${INSTRUCTIONS}\n输出必须是一个 JSON 对象，符合这个 JSON Schema，不要用代码块包起来：\n${JSON.stringify(schema)}`;
  const started = Date.now();
  const out = await run({ system, prompt, images, model, timeoutMs, onToolUse: (u) => `Gemini 想用一个没开放的功能（${u.tool_name}），已停止` });
  const ms = Date.now() - started;
  recordUsage(out.usage, ms);
  let data;
  try {
    data = parseJsonReply(out.text);
  } catch {
    throw new Error('Gemini 没按格式回答');
  }
  if (!data || typeof data !== 'object') throw new Error('Gemini 没按格式回答');
  return { data, usage: out.usage, ms };
}

/** 对话用：自定义系统提示，返回 { text, usage, ms }。按设置接上联网和本地只读查询 */
export async function runGeminiText({ prompt, instructions, model, images = [], timeoutMs = 180_000, signal, lookupLog = null, web = 'disabled', webLog = null }) {
  const webOn = web !== 'disabled';
  const onToolUse = (use) => {
    const name = String(use.tool_name || '');
    if (lookupLog && name.startsWith(MCP_PREFIX)) return '';
    if (webOn && WEB_TOOLS.has(name)) {
      const item = asCodexItem(use);
      const why = webTripwire(item);
      if (why) return why;
      if (webLog) {
        const a = item.action;
        const row = { tool: 'web', args: { kind: a.type, query: scrub(a.query || ''), url: scrub(a.url || ''), pattern: '' }, at: new Date().toISOString() };
        try {
          fs.appendFileSync(webLog, `${JSON.stringify(row)}\n`);
        } catch {}
      }
      return '';
    }
    return `Gemini 想用一个没开放的功能（${name}），已立即停止这次回答`;
  };
  const started = Date.now();
  const out = await run({ system: scrub(instructions), prompt, images, model, web: webOn, lookupLog, timeoutMs, signal, onToolUse });
  const ms = Date.now() - started;
  recordUsage(out.usage, ms, 'chat');
  if (!out.text) throw new Error('Gemini 没有给出回复');
  return { text: out.text, usage: out.usage, ms };
}
