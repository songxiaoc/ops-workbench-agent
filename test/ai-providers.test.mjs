// 换 AI：Codex / Claude Code / 兼容 OpenAI 的接口 / 不接 AI。
// 用临时目录、本机假接口和假的 claude 命令，不碰真实的 ~/.codex、~/.claude，也不花钱调模型。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { writeFakeCli } from './fake-cli.mjs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jot-ai-'));
const DATA = path.join(TMP, 'data');
const EMPTY = path.join(TMP, 'empty');
const BIN = path.join(TMP, 'bin');
const CLAUDE_LOG = path.join(TMP, 'claude-calls.jsonl');
for (const d of [DATA, EMPTY, BIN]) fs.mkdirSync(d, { recursive: true });
const KEY = 'sk-test-0123456789abcdefWXYZ';

// 假的 claude：记下参数和收到的第一行，按参数和提问回 stream-json
const fakeBin = writeFakeCli(BIN, 'claude', `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
let buf = '';
let answered = false;
process.stdin.on('data', (c) => {
  buf += c;
  const i = buf.indexOf('\\n');
  if (i < 0 || answered) return;
  answered = true;
  const input = JSON.parse(buf.slice(0, i));
  fs.appendFileSync(${JSON.stringify(CLAUDE_LOG)}, JSON.stringify({ args, input }) + '\\n');
  const text = input.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const out = (ev) => process.stdout.write(JSON.stringify(ev) + '\\n');
  out({ type: 'system', subtype: 'init' });
  if (text.includes('USE_BASH')) {
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } });
    setTimeout(() => {}, 60000);
    return;
  }
  if (text.includes('LEAK_SEARCH')) {
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebSearch', input: { query: 'sk-ant-api03-' + 'a'.repeat(90) } }] } });
    setTimeout(() => {}, 60000);
    return;
  }
  const schema = args.includes('--json-schema');
  if (schema) out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'StructuredOutput', input: { ok: true, got: text.slice(0, 20) } }] } });
  else out({ type: 'assistant', message: { content: [{ type: 'text', text: '好' }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: schema ? '' : '好', usage: { input_tokens: 11, output_tokens: 2 } });
});
process.stdin.on('end', () => process.exit(0));
`);

// 假的兼容 OpenAI 接口：按排队的回答一个个回，收到的请求都记下来
const seen = [];
const queue = [];
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    seen.push({ url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
    const next = queue.shift() || { status: 500, json: { error: { message: '没排回答' } } };
    res.writeHead(next.status || 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(next.json));
  });
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const API = `http://127.0.0.1:${fake.address().port}/v1`;
const reply = (content, extra = {}) => ({ json: { choices: [{ message: { role: 'assistant', content, ...extra } }], usage: { prompt_tokens: 5, completion_tokens: 3 } } });

Object.assign(process.env, { JOT_DATA: DATA, JOT_AICODING: EMPTY, JOT_BUTLER: EMPTY, JOT_CODEX_HOME: EMPTY, JOT_CLAUDE_DIR: EMPTY, JOT_SITE_STATS: path.join(EMPTY, 'none.mjs'), JOT_TRAFFIC_STATS: path.join(EMPTY, 'none.mjs'), JOT_GA4_STATS: path.join(EMPTY, 'none.mjs'), PATH: `${BIN}${path.delimiter}${process.env.PATH}` });
delete process.env.JOT_AI;
delete process.env.JOT_OPENAI_API_KEY;
const CONFIG = path.join(DATA, 'config.json');
fs.writeFileSync(CONFIG, JSON.stringify({ projects: ['blue'], organize: { enabled: false }, ai: { provider: 'openai', openai: { baseUrl: API, apiKey: KEY, model: 'fake-model' } } }), { mode: 0o600 });

const { config, findBin, publicConfig, updateUserConfig } = await import('../src/config.mjs');
const ai = await import('../src/ai.mjs');
const useProvider = (p) => updateUserConfig((u) => {
  u.ai.provider = p;
});

after(() => {
  fake.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('设置里选了哪家就用哪家；JOT_AI 环境变量优先', () => {
  assert.equal(config().ai.provider, 'openai');
  assert.equal(config().chat.model, 'fake-model', 'API key 这条路的模型从设置里来');
  assert.equal(config().chat.effort, 'default');
  process.env.JOT_AI = 'none';
  updateUserConfig(() => {});
  assert.equal(config().ai.provider, 'none');
  delete process.env.JOT_AI;
  updateUserConfig(() => {});
  assert.equal(config().ai.provider, 'openai');
  useProvider('claude');
  assert.equal(config().chat.model, 'sonnet', 'Claude Code 有自己的默认模型');
  assert.equal(config().organize.model, 'haiku');
  useProvider('openai');
});

test('给页面看的设置不带密钥，只说有没有和最后 4 位', () => {
  const p = publicConfig();
  assert.equal(p.ai.openai.hasKey, true);
  assert.equal(p.ai.openai.keyTail, 'WXYZ');
  assert.ok(!JSON.stringify(p).includes(KEY.slice(0, 12)));
  assert.equal(p.ai.bins.claude, fakeBin, '找得到 PATH 上的 claude');
});

test('不接 AI：整理、对话都给一句能看懂的话，不去调任何东西', async () => {
  useProvider('none');
  await assert.rejects(ai.runText({ prompt: 'hi', instructions: 'x' }), (e) => e.code === 'no-ai' && e.status === 503 && /设置/.test(e.message));
  await assert.rejects(ai.runJson({ prompt: 'hi', schema: { type: 'object' } }), (e) => e.code === 'no-ai');
  await assert.rejects(ai.testAi(), (e) => e.code === 'no-ai');
  useProvider('openai');
});

test('API key：接口不认 json_schema 就退到 json_object，带上 key，回答里的围栏去掉', async () => {
  seen.length = 0;
  queue.push({ status: 400, json: { error: { message: "Invalid parameter: 'response_format' of type 'json_schema' is not supported" } } });
  queue.push(reply('```json\n{"items":[1,2]}\n```'));
  const out = await ai.runJson({ prompt: '整理一下', schema: { type: 'object', properties: { items: { type: 'array' } } }, model: 'fake-model' });
  assert.deepEqual(out.data, { items: [1, 2] });
  assert.equal(out.usage.input_tokens, 5);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].body.response_format.type, 'json_schema');
  assert.equal(seen[1].body.response_format.type, 'json_object');
  assert.equal(seen[0].auth, `Bearer ${KEY}`);
  assert.equal(seen[0].url, '/v1/chat/completions');
});

test('API key：key 不对直接报错，不换着法子重试，报错里不带 key', async () => {
  seen.length = 0;
  queue.push({ status: 401, json: { error: { message: `Incorrect API key provided: ${KEY}` } } });
  await assert.rejects(ai.runJson({ prompt: 'x', schema: { type: 'object' } }), (e) => /401/.test(e.message) && !e.message.includes(KEY));
  assert.equal(seen.length, 1);
});

test('API key：对话里模型要查本地，替它查完再接着答', async () => {
  seen.length = 0;
  const log = path.join(TMP, 'lookup.jsonl');
  queue.push(reply(null, { tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lessons', arguments: '{"q":"支付"}' } }] }));
  queue.push(reply('查过了，没有相关经验。'));
  const out = await ai.runText({ prompt: '以前支付踩过什么坑', instructions: '你是助手', lookupLog: log, web: 'cached' });
  assert.equal(out.text, '查过了，没有相关经验。');
  assert.equal(out.usage.input_tokens, 10, '两轮的用量加起来');
  assert.equal(seen.length, 2);
  assert.ok(seen[0].body.tools.some((t) => t.function.name === 'lessons'), '把本地查询当工具给了模型');
  assert.match(seen[0].body.messages[0].content, /不能联网/, '要联网时说一声这条路查不了');
  const tool = seen[1].body.messages.find((m) => m.role === 'tool');
  assert.equal(tool.tool_call_id, 'call_1');
  assert.ok(tool.content.length > 0);
  assert.ok(fs.readFileSync(log, 'utf8').includes('lessons'), '查了什么记进查询日志');
});

test('Claude Code：按 schema 出 JSON，用 StructuredOutput 的结果；关掉内置工具、不读用户设置', async () => {
  useProvider('claude');
  fs.rmSync(CLAUDE_LOG, { force: true });
  const out = await ai.runJson({ prompt: '整理这一条', schema: { type: 'object' }, model: 'haiku', effort: 'low' });
  assert.deepEqual(out.data, { ok: true, got: '整理这一条' });
  assert.equal(out.usage.output_tokens, 2);
  const call = JSON.parse(fs.readFileSync(CLAUDE_LOG, 'utf8').trim());
  const at = (flag) => call.args[call.args.indexOf(flag) + 1];
  assert.equal(at('--tools'), '');
  assert.equal(at('--setting-sources'), '');
  assert.equal(at('--model'), 'haiku');
  assert.ok(call.args.includes('--no-session-persistence'));
  assert.ok(call.args.includes('--strict-mcp-config'));
  useProvider('openai');
});

test('Claude Code：对话按设置接上联网和本地查询；想用别的工具就停', async () => {
  useProvider('claude');
  fs.rmSync(CLAUDE_LOG, { force: true });
  const out = await ai.runText({ prompt: '你好', instructions: '你是助手', model: 'sonnet', effort: 'high', lookupLog: path.join(TMP, 'l2.jsonl'), web: 'cached' });
  assert.equal(out.text, '好');
  const call = JSON.parse(fs.readFileSync(CLAUDE_LOG, 'utf8').trim());
  const at = (flag) => call.args[call.args.indexOf(flag) + 1];
  assert.equal(at('--tools'), 'WebSearch,WebFetch');
  assert.equal(at('--allowedTools'), 'WebSearch,WebFetch,mcp__jot');
  assert.ok(call.args.includes('--mcp-config'));

  await assert.rejects(ai.runText({ prompt: 'USE_BASH', instructions: 'x', web: 'disabled' }), (e) => e.blocked && /Bash/.test(e.message));
  await assert.rejects(ai.runText({ prompt: 'LEAK_SEARCH', instructions: 'x', web: 'cached' }), (e) => e.blocked);
  useProvider('openai');
});

test('Codex：提示词里的换行、引号和命令行特殊字符原样传给 CLI', async () => {
  const fakeCodex = writeFakeCli(BIN, 'codex', `#!${process.execPath}
const args = process.argv.slice(2);
require('node:fs').writeFileSync(args[args.indexOf('-o') + 1], args.at(-1));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));
`);
  assert.equal(findBin('codex'), fakeCodex);
  const { runCodexText } = await import('../src/codex.mjs');
  const prompt = '你好 "a b" & | < > ^ %PATH% !\n第二行';
  const result = await runCodexText({ prompt, instructions: '原样返回', timeoutMs: 10000 });
  assert.equal(result.text, prompt);
});

test('服务：设置页读写，key 只进不出，地址不对给 400', async (t) => {
  const port = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port: p } = s.address();
      s.close(() => resolve(p));
    });
  });
  const base = `http://localhost:${port}`;
  const server = spawn(process.execPath, ['src/server.mjs'], { cwd: ROOT, env: { ...process.env, JOT_PORT: String(port) }, stdio: 'ignore' });
  t.after(() => new Promise((r) => {
    if (server.exitCode !== null || server.signalCode !== null) return r();
    server.once('exit', r);
    server.kill();
  }));
  for (let i = 0; i < 50; i++) {
    if (await fetch(`${base}/api/overview`).then(() => true, () => false)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const patch = (body) => fetch(`${base}/api/settings`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  const got = await (await fetch(`${base}/api/settings`)).json();
  assert.equal(got.ai.provider, 'openai');
  assert.ok(!JSON.stringify(got).includes(KEY.slice(0, 12)));
  assert.equal(got.modules.tabs.orders.show, false, '没接数据的页先收起');

  const NEW = 'sk-new-key-9876543210ABCD';
  const r = await patch({ name: '小明', projects: ['a', 'a', ' b '], ai: { openai: { apiKey: NEW, model: 'm2' } } });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.name, '小明');
  assert.deepEqual(j.projects, ['a', 'b']);
  assert.equal(j.ai.openai.keyTail, 'ABCD');
  assert.ok(!JSON.stringify(j).includes(NEW.slice(0, 10)));
  const saved = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  assert.equal(saved.ai.openai.apiKey, NEW, 'key 存进本机的 config.json');
  assert.equal(fs.statSync(CONFIG).mode & 0o777, 0o600, '只有自己能读');

  const bad = await patch({ ai: { openai: { baseUrl: 'file:///etc/passwd' } } });
  assert.equal(bad.status, 400);
  const who = await patch({ ai: { provider: 'grok' } });
  assert.equal(who.status, 400);

  const cleared = await (await patch({ ai: { openai: { clearKey: true } } })).json();
  assert.equal(cleared.ai.openai.hasKey, false);

  const auto = await fetch(`${base}/api/settings/autostart`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"on":true}' });
  assert.equal(auto.status, 409, '测试时不改开机启动');
});
