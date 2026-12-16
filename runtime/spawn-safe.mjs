import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const SAFE_MODEL_RE = /^[a-zA-Z0-9._:@/-]{1,128}$/;
const CMD_UNSAFE_RE = /[&|<>^%\r\n]/;

export function validateSafeModel(model) {
  const s = String(model || '').trim();
  if (!s) return '';
  if (!SAFE_MODEL_RE.test(s)) {
    throw new Error(`模型名称包含非法字符：${s.slice(0, 40)}`);
  }
  return s;
}

/**
 * Resolve Windows npm .cmd shims to their underlying Node entry script so we can spawn
 * `node <script>` directly with `shell: false`, completely avoiding cmd.exe command injection.
 */
export function unwrapWindowsShim(command) {
  if (process.platform !== 'win32') return null;
  if (!/\.(?:cmd|bat)$/i.test(command) || !fs.existsSync(command)) return null;
  try {
    const content = fs.readFileSync(command, 'utf8');
    const baseDir = path.dirname(command);
    // Match standard npm/pnpm shim: "%dp0%\node_modules\...\cli.js" or "%~dp0\...\cli.mjs"
    const m = content.match(/"%(?:~?dp0|basedir)%[\\/]([^"\r\n]+\.(?:[cm]?js))"/i);
    if (m) {
      const target = path.resolve(baseDir, m[1].replace(/\//g, '\\'));
      if (fs.existsSync(target)) {
        return { command: process.execPath, prefixArgs: [target] };
      }
    }
    // Match exe shim: "%~dp0\foo.exe"
    const mExe = content.match(/"%(?:~?dp0|basedir)%[\\/]([^"\r\n]+\.exe)"/i);
    if (mExe) {
      const target = path.resolve(baseDir, mExe[1].replace(/\//g, '\\'));
      if (fs.existsSync(target)) {
        return { command: target, prefixArgs: [] };
      }
    }
  } catch {}
  return null;
}

export function spawnSafe(command, args = [], options = {}) {
  let finalCmd = command;
  let finalArgs = [...args];

  // Run .cjs / .mjs / .js entries directly via Node without shell
  if (/\.(?:[cm]?js)$/i.test(finalCmd)) {
    finalArgs = [finalCmd, ...finalArgs];
    finalCmd = process.execPath;
  } else if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(finalCmd)) {
    const unwrapped = unwrapWindowsShim(finalCmd);
    if (unwrapped) {
      finalCmd = unwrapped.command;
      finalArgs = [...unwrapped.prefixArgs, ...finalArgs];
    } else {
      for (const a of finalArgs) {
        if (CMD_UNSAFE_RE.test(String(a))) {
          throw new Error('Windows .cmd 包装器禁止在命令行参数中传递特殊 shell 元字符，请使用可执行文件或 stdin 通道。');
        }
      }
      const quotedCmd = /\s/.test(finalCmd) ? `"${finalCmd}"` : finalCmd;
      const quotedArgs = finalArgs.map((a) => (/\s/.test(String(a)) ? `"${String(a).replace(/"/g, '""')}"` : String(a)));
      return spawn(quotedCmd, quotedArgs, { ...options, shell: true });
    }
  }

  return spawn(finalCmd, finalArgs, { ...options, shell: false });
}

export function killProcessTree(child) {
  if (!child || child.killed || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 4000,
        windowsHide: true,
      });
      return;
    } catch {}
  }
  try {
    child.kill('SIGTERM');
  } catch {}
}
