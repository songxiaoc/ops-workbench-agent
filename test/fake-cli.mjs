import fs from 'node:fs';
import path from 'node:path';

// Windows 上模拟 npm 安装生成的 .cmd，其他系统直接执行带 shebang 的脚本。
export function writeFakeCli(dir, name, source) {
  const bin = path.join(dir, name);
  if (process.platform !== 'win32') {
    fs.writeFileSync(bin, source, { mode: 0o755 });
    return bin;
  }
  const entry = path.join('node_modules', name, 'bin', 'fake cli.cjs');
  const script = path.join(dir, entry);
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, source);
  fs.writeFileSync(bin + '.cmd', `@node "%dp0%\\${entry}" %*\r\n`);
  return bin + '.cmd';
}
