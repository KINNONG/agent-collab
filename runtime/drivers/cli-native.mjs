import fs from 'node:fs';
import { redactSecrets } from '../paths.mjs';
import { resolveExecutableOnPath } from '../scanner.mjs';
import { killProcessTree, spawnSafe, validateSafeModel } from '../spawn-safe.mjs';

function parseCodexJsonl(stdout) {
  const texts = [];
  const changedFiles = new Set();
  let sessionId = null;
  let usage = null;
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const ev = JSON.parse(t);
      if (ev.thread_id) sessionId = ev.thread_id;
      if (ev.usage) usage = ev.usage;
      if (ev.type === 'item.completed' && ev.item) {
        if (ev.item.type === 'agent_message' && ev.item.text) texts.push(ev.item.text);
        if (ev.item.type === 'file_change' && Array.isArray(ev.item.changes)) {
          for (const c of ev.item.changes) {
            if (c?.path) changedFiles.add(`${c.kind || 'update'} ${c.path}`);
          }
        }
      }
    } catch {}
  }
  return { reply: texts.join('\n\n').trim(), changedFiles: [...changedFiles], sessionId, usage };
}

function parseClaudeStreamJson(stdout) {
  let reply = '';
  let sessionId = null;
  let usage = null;
  const fallbackTexts = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const ev = JSON.parse(t);
      if (ev.session_id) sessionId = ev.session_id;
      if (ev.type === 'result') {
        if (typeof ev.result === 'string' && ev.result.trim()) reply = ev.result.trim();
        if (ev.usage) usage = ev.usage;
      }
      if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
        for (const blk of ev.message.content) {
          if (blk?.type === 'text' && blk.text) fallbackTexts.push(blk.text);
        }
      }
    } catch {}
  }
  return { reply: reply || fallbackTexts.join('\n').trim(), changedFiles: [], sessionId, usage };
}

export const cliNativeDriver = {
  type: 'cli-native',
  capabilities: { write: true, resume: false, stream: false, web: false },

  async health(providerCfg) {
    const cmd = providerCfg?.command;
    if (!cmd) return { ok: false, error: '未配置 CLI 命令' };
    if (fs.existsSync(cmd) || resolveExecutableOnPath(cmd)) {
      return { ok: true, version: 'CLI 就绪' };
    }
    return { ok: false, error: `未找到命令：${cmd}（运行 agent-collab doctor 可查看安装与登录指引）` };
  },

  async run(job, emit = () => {}) {
    const {
      providerCfg,
      model,
      systemPrompt,
      prompt,
      files,
      cwd = process.cwd(),
      permission = 'read-only',
      timeoutSec = 600,
    } = job;

    const cmd = providerCfg?.command;
    if (!cmd) return { status: 'error', error: '缺少 CLI command 配置', providerType: 'cli-native' };

    const kind = providerCfg.cliKind || 'generic';
    // Refuse read-only jobs on CLI kinds that cannot enforce read-only sandboxing
    if (permission === 'read-only' && !['codex', 'claude'].includes(kind) && !providerCfg.allowUnenforcedReadOnly) {
      return {
        status: 'error',
        error: `驱动 cli:${kind} 不支持强制只读隔离，已拒绝执行只读任务（请改用 Codex / Claude / ACP / OpenAI-compat 席位）。`,
        providerType: `cli:${kind}`,
      };
    }

    let safeModel = '';
    try {
      safeModel = validateSafeModel(model);
    } catch (err) {
      return { status: 'error', error: err.message, providerType: `cli:${kind}` };
    }

    const fullPrompt = [
      systemPrompt,
      files?.length ? `请重点参考以下文件：${files.join(', ')}` : '',
      prompt,
    ]
      .filter(Boolean)
      .join('\n\n');

    let args = [];
    let stdinPayload = null;

    if (kind === 'codex') {
      const sandbox = permission === 'write' ? 'workspace-write' : 'read-only';
      args = ['exec', '--json', '--skip-git-repo-check', '-s', sandbox];
      if (safeModel) args.push('-m', safeModel);
      const rawEffort = String(job.effort || providerCfg.effort || '').trim().toLowerCase();
      if (/^(?:low|medium|high|xhigh|max|ultra|persistent)$/.test(rawEffort)) {
        args.push('-c', `model_reasoning_effort="${rawEffort}"`);
      }
      args.push('-c', 'approval_policy="never"', '-c', 'notify=[]');
      args.push('-');
      stdinPayload = fullPrompt;
    } else if (kind === 'claude') {
      args = ['-p', '--output-format', 'stream-json', '--verbose'];
      args.push('--permission-mode', permission === 'read-only' ? 'plan' : 'acceptEdits');
      if (safeModel) args.push('--model', safeModel);
      stdinPayload = fullPrompt;
    } else if (kind === 'agy') {
      args = ['chat', '--mode', 'agent', '--headless', '--print'];
      if (safeModel) args.push('--model', safeModel);
      args.push(fullPrompt);
    } else {
      const tplArgs = Array.isArray(providerCfg.args) && providerCfg.args.length ? providerCfg.args : [];
      let injected = false;
      args = tplArgs.map((a) => {
        if (a.includes('{prompt}')) {
          injected = true;
          return a.replace('{prompt}', fullPrompt);
        }
        return a.replace('{model}', safeModel).replace('{cwd}', cwd);
      });
      if (!injected) stdinPayload = fullPrompt;
    }

    const started = Date.now();
    emit({ type: 'progress', text: `正在调用本机 CLI（${kind}）…` });

    return await new Promise((resolve) => {
      let settled = false;
      let stdout = '';
      let stderr = '';
      let child;
      try {
        child = spawnSafe(cmd, args, {
          cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          env: { ...process.env, PYTHONUTF8: '1' },
        });
      } catch (err) {
        resolve({ status: 'error', error: `无法安全启动 ${cmd}: ${err?.message || err}`, durationMs: 0, providerType: `cli:${kind}` });
        return;
      }

      const done = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ...res, durationMs: Date.now() - started, providerType: `cli:${kind}` });
      };

      const timer = setTimeout(() => {
        killProcessTree(child);
        done({ status: 'timeout', reply: stdout.trim(), error: `CLI 执行超时（>${timeoutSec}s）` });
      }, Math.max(10, timeoutSec) * 1000);

      child.on('error', (err) => {
        const enoentHint = err?.code === 'ENOENT' ? '（未安装或未加入 PATH，可运行 agent-collab doctor 查看安装指引）' : '';
        done({ status: 'error', error: `无法启动 ${cmd}: ${err?.message || err}${enoentHint}` });
      });
      child.stdout.on('data', (b) => {
        stdout += b.toString('utf8');
      });
      child.stderr.on('data', (b) => {
        stderr += b.toString('utf8');
      });

      if (stdinPayload !== null) {
        child.stdin.write(stdinPayload, 'utf8');
      }
      child.stdin.end();

      child.on('close', (code) => {
        if (settled) return;
        let parsed = { reply: stdout.trim(), changedFiles: [], sessionId: null, usage: null };
        if (kind === 'codex') parsed = parseCodexJsonl(stdout);
        if (kind === 'claude') parsed = parseClaudeStreamJson(stdout);
        if (!parsed.reply && stdout.trim()) parsed.reply = stdout.trim();

        // Non-zero exit code MUST ALWAYS be treated as error (preserve partial reply for diagnostics)
        if (code !== 0) {
          const safeDiag = redactSecrets((stderr || stdout).trim(), { dataDir: job.dataDir }).slice(0, 300);
          done({
            status: 'error',
            reply: parsed.reply,
            error: `CLI 退出码 ${code}：${safeDiag}`,
          });
          return;
        }
        emit({ type: 'reply', text: parsed.reply });
        done({
          status: 'completed',
          reply: parsed.reply,
          changedFiles: parsed.changedFiles,
          sessionId: parsed.sessionId,
          usage: parsed.usage,
          model: safeModel,
        });
      });
    });
  },
};
