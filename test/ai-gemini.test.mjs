// Gemini CLI 这条路：用假的 gemini 命令，看传给它的参数、设置、规则文件、系统提示对不对，
// 想用没开放的工具会不会马上停、没登录时说的话、跑完会不会删掉 Gemini 存下的这次对话。
// 不碰真实的 ~/.gemini（GEMINI_CLI_HOME 指到临时目录），也不调模型。真 gemini 的联调在 ai-gemini-cli.test.mjs。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { writeFakeCli } from './fake-cli.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jot-gm-'));
const DATA = path.join(TMP, 'data');
const EMPTY = path.join(TMP, 'empty');
const BIN = path.join(TMP, 'bin');
const GHOME = path.join(TMP, 'ghome');
const WORK = path.join(TMP, 'work');
const LOG = path.join(TMP, 'gemini-calls.jsonl');
for (const d of [DATA, EMPTY, BIN, path.join(GHOME, '.gemini')]) fs.mkdirSync(d, { recursive: true });

// 假的 gemini：记下参数、收到的问题、系统提示、规则文件、工作文件夹里的设置；按问题里的暗号回 stream-json。
// 还学真 gemini 把这次对话存进 $GEMINI_CLI_HOME/.gemini/tmp/<项目>/chats/，好看跑完删没删
const fakeBin = writeFakeCli(BIN, 'gemini', `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
let stdin = '';
process.stdin.on('data', (c) => (stdin += c));
process.stdin.on('end', () => {
  const at = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
  const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
  const cwd = fs.realpathSync(process.cwd());
  fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({
    args, stdin, cwd,
    system: read(process.env.GEMINI_SYSTEM_MD || ''),
    policy: read(at('--policy') || ''),
    settings: JSON.parse(read(path.join(cwd, '.gemini', 'settings.json')) || 'null'),
    env: { trust: process.env.GEMINI_CLI_TRUST_WORKSPACE, relaunch: process.env.GEMINI_CLI_NO_RELAUNCH, browser: process.env.NO_BROWSER, lookup: process.env.JOT_LOOKUP_LOG || null },
  }) + '\\n');
  if (stdin.includes('NOT_LOGGED_IN')) {
    process.stderr.write('Please set an Auth method in your settings.json or specify GEMINI_API_KEY');
    process.exit(41);
  }
  const sid = 'abcdef12-3456-7890-abcd-ef1234567890';
  const home = path.join(process.env.GEMINI_CLI_HOME, '.gemini');
  const chats = path.join(home, 'tmp', 'jr-work', 'chats');
  fs.mkdirSync(chats, { recursive: true });
  fs.writeFileSync(path.join(home, 'projects.json'), JSON.stringify({ projects: { [cwd]: 'jr-work' } }));
  fs.writeFileSync(path.join(home, 'tmp', 'jr-work', '.project_root'), cwd);
  fs.writeFileSync(path.join(chats, 'session-2026-12-15T12-00-' + sid.slice(0, 8) + '.jsonl'), stdin);
  const out = (ev) => process.stdout.write(JSON.stringify(ev) + '\\n');
  out({ type: 'init', session_id: sid, model: at('-m') });
  if (stdin.includes('USE_SHELL')) {
    out({ type: 'tool_use', tool_name: 'run_shell_command', tool_id: 't1', parameters: { command: 'ls' } });
    setTimeout(() => {}, 60000);
    return;
  }
  if (stdin.includes('LEAK_SEARCH')) {
    out({ type: 'tool_use', tool_name: 'google_web_search', tool_id: 't1', parameters: { query: 'sk-ant-api03-' + 'a'.repeat(90) } });
    setTimeout(() => {}, 60000);
    return;
  }
  if (stdin.includes('USE_LOOKUP')) out({ type: 'tool_use', tool_name: 'mcp_jot_lessons', tool_id: 't2', parameters: { q: 'GEO' } });
  const json = /JSON Schema/.test(read(process.env.GEMINI_SYSTEM_MD || '') || '');
  const text = json ? '\`\`\`json\\n{"ok":true,"from":"gemini"}\\n\`\`\`' : '好';
  out({ type: 'message', role: 'assistant', content: text.slice(0, 5), delta: true });
  out({ type: 'message', role: 'assistant', content: text.slice(5), delta: true });
  out({ type: 'result', status: 'success', stats: { input_tokens: 21, output_tokens: 4 } });
});
`);

Object.assign(process.env, {
  JOT_DATA: DATA, JOT_AICODING: EMPTY, JOT_BUTLER: EMPTY, JOT_CODEX_HOME: EMPTY, JOT_CLAUDE_DIR: EMPTY,
  JOT_SITE_STATS: path.join(EMPTY, 'none.mjs'), JOT_TRAFFIC_STATS: path.join(EMPTY, 'none.mjs'), JOT_GA4_STATS: path.join(EMPTY, 'none.mjs'),
  GEMINI_CLI_HOME: GHOME, JOT_GEMINI_WORK: WORK, PATH: `${BIN}${path.delimiter}${process.env.PATH}`,
});
delete process.env.JOT_AI;
fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({ projects: ['blue'], organize: { enabled: false }, ai: { provider: 'gemini' } }));

const { config, publicConfig } = await import('../src/config.mjs');
const ai = await import('../src/ai.mjs');
const models = await import('../src/models.mjs');

const calls = () => fs.readFileSync(LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const lastCall = () => calls().at(-1);
const argAt = (c, f) => c.args[c.args.indexOf(f) + 1];
const chatsDir = path.join(GHOME, '.gemini', 'tmp', 'jr-work', 'chats');

after(() => fs.rmSync(TMP, { recursive: true, force: true }));

test('选 Gemini CLI：有自己的默认模型和模型列表，能找到 PATH 上的 gemini', () => {
  assert.equal(config().ai.provider, 'gemini');
  assert.equal(config().organize.model, 'flash-lite');
  assert.equal(config().chat.model, 'flash');
  assert.equal(config().chat.effort, 'default');
  assert.equal(publicConfig().ai.bins.gemini, fakeBin);
  const list = models.availableModels();
  assert.deepEqual(list.models.map((m) => m.id), ['flash-lite', 'flash', 'pro']);
  const s = models.setModel('chat', { model: 'pro' });
  assert.deepEqual(s.chat, { model: 'pro', effort: 'default' });
  assert.equal(config().chat.model, 'pro');
  models.setModel('chat', { model: 'flash' });
  assert.throws(() => models.setModel('chat', { model: 'gpt-5' }), /不在 Gemini CLI 能用的模型里/);
});

test('整理（JSON）：不开任何工具、不接 MCP、不加载扩展，系统提示整个换掉，从代码块里取出 JSON', async () => {
  const r = await ai.runJson({ prompt: '整理这条 sk-ant-api03-' + 'b'.repeat(90), schema: { type: 'object', properties: { ok: { type: 'boolean' } } }, model: 'flash-lite' });
  assert.deepEqual(r.data, { ok: true, from: 'gemini' });
  assert.deepEqual(r.usage, { input_tokens: 21, output_tokens: 4 });
  const c = lastCall();
  assert.equal(argAt(c, '-o'), 'stream-json');
  assert.equal(argAt(c, '-m'), 'flash-lite');
  assert.equal(argAt(c, '-e'), 'none', '不加载用户装的扩展');
  assert.equal(argAt(c, '--allowed-mcp-server-names'), 'none', '整理不接任何 MCP');
  assert.ok(c.args.includes('--skip-trust'));
  assert.match(c.system, /JSON Schema/);
  assert.match(c.system, /不调用任何工具/);
  assert.ok(!c.stdin.includes('b'.repeat(40)), '问题里的密钥先遮掉再发');
  assert.match(c.policy, /toolName = \["google_web_search", "web_fetch"\]\ndecision = "deny"/, '整理不联网');
  assert.match(c.policy, /toolName = "\*"\ndecision = "deny"/, '别的工具一律拒绝');
  assert.ok(!/mcpName/.test(c.policy));
  assert.deepEqual(c.settings.tools.core, ['google_web_search', 'web_fetch'], '内置工具只留联网这两个');
  assert.equal(c.settings.context.includeDirectoryTree, false);
  assert.equal(c.settings.skills.enabled, false);
  assert.equal(c.settings.hooksConfig.enabled, false);
  assert.equal(c.settings.mcpServers.jot.env.JOT_LOOKUP_LOG, '$JOT_LOOKUP_LOG', '设置里只写变量名，每次一样');
  assert.equal(c.cwd, fs.realpathSync(WORK));
  assert.deepEqual(c.env, { trust: 'true', relaunch: 'true', browser: 'true', lookup: null });
  assert.equal(fs.readdirSync(chatsDir).length, 0, 'Gemini 存下的这次对话跑完就删掉');
});

test('对话：按设置放开联网和 jot 查询，查询记录的位置从环境变量传过去；附图时说一声看不了', async () => {
  const lookupLog = path.join(TMP, 'lookup.jsonl');
  const webLog = path.join(TMP, 'web.jsonl');
  fs.mkdirSync(chatsDir, { recursive: true });
  fs.writeFileSync(path.join(chatsDir, 'session-keep-99999999.jsonl'), '别的会话');
  const img = path.join(TMP, 'a.png');
  fs.writeFileSync(img, 'png');
  const r = await ai.runText({ prompt: 'USE_LOOKUP 查一下', instructions: '你是助手', model: 'flash', lookupLog, web: 'live', webLog, images: [img] });
  assert.equal(r.text, '好');
  const c = lastCall();
  assert.equal(argAt(c, '--allowed-mcp-server-names'), 'jot');
  assert.equal(c.system, '你是助手');
  assert.match(c.policy, /toolName = \["google_web_search", "web_fetch"\]\ndecision = "allow"/);
  assert.match(c.policy, /mcpName = "jot"\ntoolName = "\*"\ndecision = "allow"/);
  assert.equal(c.env.lookup, lookupLog);
  assert.match(c.stdin, /附了 1 张图，Gemini 这条路现在看不了图/);
  assert.deepEqual(fs.readdirSync(chatsDir), ['session-keep-99999999.jsonl'], '只删这一次的，别的会话不动');
});

test('想用没开放的工具、联网请求里带密钥：马上停，不等它跑完', async () => {
  const t = Date.now();
  await assert.rejects(ai.runText({ prompt: 'USE_SHELL', instructions: 'x', model: 'flash' }), (e) => e.blocked && /run_shell_command/.test(e.message));
  await assert.rejects(ai.runText({ prompt: 'LEAK_SEARCH', instructions: 'x', model: 'flash', web: 'live' }), (e) => e.blocked && /密钥/.test(e.message));
  assert.ok(Date.now() - t < 20_000);
});

test('没登录：说清楚去终端里登录，不弹浏览器', async () => {
  await assert.rejects(ai.runText({ prompt: 'NOT_LOGGED_IN', instructions: 'x', model: 'flash' }), /Gemini 还没登录：在终端里打一次 gemini/);
  assert.equal(lastCall().env.browser, 'true');
});
