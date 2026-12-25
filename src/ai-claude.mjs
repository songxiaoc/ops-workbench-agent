// 无头调用 Claude Code（claude -p）：用 Claude 订阅，不走 API key。
// 和 codex.mjs 同一套规矩：不进会话历史（--no-session-persistence），不读用户的设置、CLAUDE.md、MCP（--setting-sources ""、
// --strict-mcp-config），在临时空目录里跑；内置工具全关（--tools ""），对话按设置只放开联网搜索、打开网页和本地只读查询（jot MCP）。
// 模型想用别的工具，或者联网请求里出现像密钥的东西，立刻结束这一问。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnCli } from './ai-cli.mjs';
import { ROOT } from './config.mjs';
import { childEnv, INSTRUCTIONS, lookupEnv, recordUsage, webTripwire } from './codex.mjs';
import { redact } from './redact.mjs';

const scrub = (s) => redact(String(s ?? '')).text;
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), `jot-cl-${crypto.randomBytes(3).toString('hex')}-`));
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

/** 用户消息：图片（base64）在前，文字在后；Claude 不认的图片格式（heic、tiff…）跳过 */
export function userMessage(prompt, images = []) {
  const content = [];
  for (const img of images) {
    const type = MIME[path.extname(img).toLowerCase()];
    if (!type) continue;
    try {
      content.push({ type: 'image', source: { type: 'base64', media_type: type, data: fs.readFileSync(img).toString('base64') } });
    } catch {}
  }
  content.push({ type: 'text', text: prompt });
  return { type: 'user', message: { role: 'user', content } };
}

const WEB_TOOLS = new Set(['WebSearch', 'WebFetch']);

/** 一次 tool_use 在 Codex 那边对应的事件，好复用 webTripwire（联网请求里有密钥就停） */
function asCodexItem(use) {
  const input = use.input || {};
  if (use.name === 'WebSearch') return { type: 'web_search', action: { type: 'search', query: String(input.query || '') }, input };
  return { type: 'web_search', action: { type: 'open_page', url: String(input.url || ''), pattern: String(input.prompt || '') }, input };
}

function execClaude(args, { cwd, input, timeoutMs, signal, onToolUse }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('已停止'), { stopped: true }));
    const child = spawnCli('claude', args, { env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'], cwd });
    let result = null;
    let structured = null;
    let lastText = '';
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
        if (ev.type === 'assistant') {
          for (const block of ev.message?.content || []) {
            if (block.type === 'text' && block.text) lastText = block.text;
            if (block.type === 'tool_use') {
              if (block.name === 'StructuredOutput') structured = block.input;
              else if (onToolUse && !blocked) {
                const why = onToolUse(block);
                if (why) {
                  blocked = String(why);
                  child.kill('SIGKILL');
                }
              }
            }
          }
        }
        if (ev.type === 'result') {
          result = ev;
          // 答完了：stream-json 输入时要关掉 stdin 它才退出
          try {
            child.stdin.end();
          } catch {}
        }
      }
    });
    let stderr = '';
    child.stderr.on('data', (c) => {
      stderr = (stderr + c).slice(-500);
    });
    const onAbort = () => {
      stopped = true;
      child.kill('SIGTERM');
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Claude Code 超时（${timeoutMs / 1000} 秒）`));
    }, timeoutMs);
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    child.on('error', (e) => {
      done();
      reject(e.code === 'ENOENT' ? new Error('找不到 claude 命令，先装好 Claude Code（npm i -g @anthropic-ai/claude-code）') : e);
    });
    child.on('close', (code) => {
      done();
      if (blocked) return reject(Object.assign(new Error(blocked), { blocked: true }));
      if (stopped) return reject(Object.assign(new Error('已停止'), { stopped: true }));
      if (!result) return reject(new Error(`Claude Code 退出码 ${code}：${stderr.slice(-200) || '没有结果'}`));
      if (result.is_error || result.subtype !== 'success') return reject(new Error(`Claude Code 出错：${String(result.result || result.subtype || '').slice(0, 300)}`));
      const usage = { input_tokens: (result.usage?.input_tokens || 0) + (result.usage?.cache_read_input_tokens || 0) + (result.usage?.cache_creation_input_tokens || 0), output_tokens: result.usage?.output_tokens || 0 };
      resolve({ usage, text: String(result.result || lastText || '').trim(), structured: result.structured_output ?? structured });
    });
    child.stdin.on('error', () => {});
    child.stdin.write(`${JSON.stringify(input)}\n`);
  });
}

function baseArgs({ model, effort, system }) {
  const args = [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config',
    '--system-prompt', system,
  ];
  if (model) args.push('--model', model);
  if (effort && effort !== 'default') args.push('--effort', effort);
  return args;
}

/** 跑一次，按 schema 返回 { data, usage, ms }；失败抛错 */
export async function runClaudeJson({ prompt, schema, model, effort, images = [], timeoutMs = 180_000 }) {
  const tmp = tmpDir();
  const args = [...baseArgs({ model, effort, system: INSTRUCTIONS }), '--tools', '', '--json-schema', JSON.stringify(schema)];
  const started = Date.now();
  try {
    const out = await execClaude(args, { cwd: tmp, input: userMessage(scrub(prompt), images), timeoutMs, onToolUse: (u) => `Claude 想用一个没开放的功能（${u.name}），已停止` });
    const ms = Date.now() - started;
    recordUsage(out.usage, ms);
    let data = out.structured;
    if (!data) {
      const m = out.text.match(/\{[\s\S]*\}/);
      if (!m) throw new Error('Claude Code 没按格式回答');
      data = JSON.parse(m[0]);
    }
    return { data, usage: out.usage, ms };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** 对话用：自定义系统提示，返回 { text, usage, ms }。按设置接上联网和本地只读查询 */
export async function runClaudeText({ prompt, instructions, model, effort, images = [], timeoutMs = 180_000, signal, lookupLog = null, web = 'disabled', webLog = null }) {
  const tmp = tmpDir();
  const webOn = web !== 'disabled';
  const tools = webOn ? ['WebSearch', 'WebFetch'] : [];
  const args = [...baseArgs({ model, effort, system: scrub(instructions) }), '--tools', tools.join(',')];
  const allowed = [...tools];
  if (lookupLog) {
    const cfg = path.join(tmp, 'mcp.json');
    fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { jot: { command: process.execPath, args: [path.join(ROOT, 'src', 'lookup-mcp.mjs')], env: lookupEnv(lookupLog) } } }));
    args.push('--mcp-config', cfg);
    allowed.push('mcp__jot');
  }
  if (allowed.length) args.push('--allowedTools', allowed.join(','));
  const onToolUse = (use) => {
    if (lookupLog && String(use.name).startsWith('mcp__jot__')) return '';
    if (webOn && WEB_TOOLS.has(use.name)) {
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
    return `Claude 想用一个没开放的功能（${use.name}），已立即停止这次回答`;
  };
  const started = Date.now();
  try {
    const out = await execClaude(args, { cwd: tmp, input: userMessage(scrub(prompt), images), timeoutMs, signal, onToolUse });
    const ms = Date.now() - started;
    recordUsage(out.usage, ms, 'chat');
    if (!out.text) throw new Error('Claude Code 没有给出回复');
    return { text: out.text, usage: out.usage, ms };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
