import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { findBin } from './config.mjs';

export function spawnCli(name, args, options) {
  const bin = findBin(name) || name;
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(bin)) {
    return spawn(bin, args, options);
  }

  // npm 的批处理末尾用 "%dp0%\node_modules\…\cli.js" %* 转发参数。
  // 直接用 Node 跑这个入口，避免 cmd.exe 重新解释提示词、JSON 和路径。
  const shim = fs.readFileSync(bin, 'utf8');
  const entry = shim.match(/"%(?:dp0%|~dp0)[\\/]?([^"\r\n]+\.[cm]?js)"\s+%\*/i)?.[1];
  if (!entry) throw new Error('无法识别 ' + name + ' 的批处理入口，请使用 npm 安装的命令或可执行文件');
  const script = path.resolve(path.dirname(bin), entry);
  return spawn(process.execPath, [script, ...args], options);
}
