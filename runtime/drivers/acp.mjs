import fs from 'node:fs';
import { redactSecrets } from '../paths.mjs';
import { resolveExecutableOnPath } from '../scanner.mjs';
import { killProcessTree, spawnSafe } from '../spawn-safe.mjs';

export function selectPermissionOption(params = {}, allowWrite = false) {
  const options = Array.isArray(params.options) ? params.options : [];
  if (!options.length) return { outcome: { outcome: 'cancelled' } };

  const toolKind = String(params.toolCall?.kind || params.kind || '').toLowerCase();
  const isReadOnlyTool = ['read', 'search', 'fetch', 'think', 'list', 'glob', 'grep'].includes(toolKind);
  const shouldAllow = allowWrite || isReadOnlyTool;

  const pick = (kinds) => options.find((o) => kinds.includes(String(o.kind || '').toLowerCase()));
  if (shouldAllow) {
    const chosen = pick(['allow_once', 'allow_always']);
    return chosen?.optionId
      ? { outcome: { outcome: 'selected', optionId: chosen.optionId } }
      : { outcome: { outcome: 'cancelled' } };
  }

  // Strictly reject write/exec when read-only: NEVER fall back to an allow option
  const reject = pick(['reject_once', 'reject_always']);
  return reject?.optionId
    ? { outcome: { outcome: 'selected', optionId: reject.optionId } }
    : { outcome: { outcome: 'cancelled' } };
}

function extractChunkText(update = {}) {
  const kind = String(update.sessionUpdate || update.type || '').toLowerCase();
  if (kind === 'agent_message_chunk' || kind === 'agent_message') {
    if (typeof update.content === 'string') return update.content;
    if (update.content?.type === 'text' && typeof update.content?.text === 'string') return update.content.text;
    if (Array.isArray(update.content)) {
      return update.content.map((c) => (typeof c === 'string' ? c : c?.text || '')).join('');
    }
    if (typeof update.text === 'string') return update.text;
    if (typeof update.delta === 'string') return update.delta;
  }
  return '';
}

export const acpDriver = {
  type: 'acp',
  capabilities: { write: true, resume: false, stream: true, web: false },

  async health(providerCfg) {
    const cmd = providerCfg?.command;
    if (!cmd) return { ok: false, error: '未配置 ACP 命令' };
    if (fs.existsSync(cmd) || resolveExecutableOnPath(cmd)) {
      return { ok: true, version: 'ACP 就绪' };
    }
    return { ok: false, error: `未找到命令：${cmd}（运行 agent-collab doctor 可查看安装与登录指引）` };
  },

  async run(job, emit = () => {}) {
    const {
      providerCfg,
      systemPrompt,
      prompt,
      files,
      cwd = process.cwd(),
      permission = 'read-only',
      timeoutSec = 600,
    } = job;

    const cmd = providerCfg?.command;
    const args = Array.isArray(providerCfg?.args) ? providerCfg.args : [];
    if (!cmd) {
      return { status: 'error', error: 'ACP 驱动缺少 command 配置', providerType: 'acp' };
    }

    const started = Date.now();
    const allowWrite = permission === 'write';
    const fullPrompt = [
      systemPrompt,
      files?.length ? `请重点参考以下文件：${files.join(', ')}` : '',
      prompt,
    ]
      .filter(Boolean)
      .join('\n\n');

    return await new Promise((resolve) => {
      let settled = false;
      let childExited = false;
      let nextId = 1;
      let sessionId = null;
      let stdoutBuf = '';
      let stderrBuf = '';
      const chunks = [];
      const pending = new Map();

      let child;
      try {
        child = spawnSafe(cmd, args, {
          cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          env: { ...process.env, PYTHONUTF8: '1' },
        });
      } catch (err) {
        resolve({ status: 'error', error: `无法安全启动 ACP 进程：${err?.message || err}`, durationMs: 0, providerType: 'acp' });
        return;
      }

      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        for (const [, p] of pending) p.reject(new Error('ACP 连接已关闭'));
        pending.clear();
        const donePayload = { ...result, durationMs: Date.now() - started, providerType: 'acp' };
        if (childExited) {
          resolve(donePayload);
          return;
        }
        try {
          child.stdin.end();
        } catch {}
        killProcessTree(child);
        const exitGuard = setTimeout(() => resolve(donePayload), 500);
        child.once('close', () => {
          clearTimeout(exitGuard);
          resolve(donePayload);
        });
      };

      const sendRaw = (obj) => {
        if (settled || child.killed || !child.stdin.writable) return;
        child.stdin.write(`${JSON.stringify(obj)}\n`, 'utf8');
      };

      const callRpc = (method, params) =>
        new Promise((res, rej) => {
          const id = nextId++;
          pending.set(id, { resolve: res, reject: rej, method });
          sendRaw({ jsonrpc: '2.0', id, method, params });
        });

      const timer = setTimeout(() => {
        if (sessionId) {
          sendRaw({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
        }
        finish({
          status: 'timeout',
          reply: chunks.join('').trim(),
          error: `ACP 执行超时（>${timeoutSec}s）`,
          sessionId,
        });
      }, Math.max(10, timeoutSec) * 1000);

      child.on('error', (err) => {
        const enoentHint = err?.code === 'ENOENT' ? '（未安装或未加入 PATH，可运行 agent-collab doctor 查看安装指引）' : '';
        finish({ status: 'error', error: `无法启动 ACP 进程 ${cmd}: ${err?.message || err}${enoentHint}` });
      });

      child.stderr.on('data', (buf) => {
        stderrBuf += buf.toString('utf8');
        if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
      });

      child.stdout.on('data', (buf) => {
        stdoutBuf += buf.toString('utf8');
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }

          if (msg.id !== undefined && !msg.method && pending.has(msg.id)) {
            const p = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) {
              p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            } else {
              p.resolve(msg.result);
            }
            continue;
          }

          if (msg.id !== undefined && msg.method) {
            if (msg.method === 'session/request_permission') {
              sendRaw({
                jsonrpc: '2.0',
                id: msg.id,
                result: selectPermissionOption(msg.params, allowWrite),
              });
            } else {
              sendRaw({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32601, message: `Method not supported: ${msg.method}` },
              });
            }
            continue;
          }

          if (msg.method === 'session/update') {
            const update = msg.params?.update || msg.params || {};
            const delta = extractChunkText(update);
            if (delta) {
              chunks.push(delta);
              emit({ type: 'progress', text: delta });
            } else if (update.toolCall?.title || update.title) {
              emit({ type: 'progress', text: `执行工具：${update.toolCall?.title || update.title}` });
            }
          }
        }
      });

      child.on('close', (code) => {
        childExited = true;
        if (!settled) {
          // Process exited BEFORE session/prompt resolved -> ALWAYS an error, never false completed
          const safeStderr = redactSecrets(stderrBuf.trim(), { dataDir: job.dataDir }).slice(0, 260);
          finish({
            status: 'error',
            reply: chunks.join('').trim(),
            error: `ACP 进程提前退出（code=${code}）：${safeStderr}`,
            sessionId,
          });
        }
      });

      (async () => {
        try {
          emit({ type: 'progress', text: '正在初始化 ACP 会话…' });
          await callRpc('initialize', {
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            clientInfo: { name: 'agent-collab', version: '0.2.1' },
          });

          const created = await callRpc('session/new', { cwd, mcpServers: [] });
          sessionId = created?.sessionId || created?.id || null;
          if (!sessionId) throw new Error('ACP session/new 未返回 sessionId');

          emit({ type: 'progress', text: 'ACP 已连接，正在思考…' });
          const promptRes = await callRpc('session/prompt', {
            sessionId,
            prompt: [{ type: 'text', text: fullPrompt }],
          });

          const finalText =
            chunks.join('').trim() ||
            String(promptRes?.reply || promptRes?.text || '').trim();

          emit({ type: 'reply', text: finalText });
          finish({
            status: 'completed',
            reply: finalText,
            changedFiles: [],
            usage: promptRes?.usage || null,
            sessionId,
          });
        } catch (err) {
          const safeRawErr = redactSecrets(err?.message || String(err), { dataDir: job.dataDir });
          const safeStderr = redactSecrets(stderrBuf.trim(), { dataDir: job.dataDir }).slice(0, 180);
          const hint = /authentication required|unauthorized|not logged in/i.test(safeRawErr)
            ? '（请先在本机终端运行该工具的 login 登录命令完成认证）'
            : '';
          finish({
            status: 'error',
            reply: chunks.join('').trim(),
            error: `ACP 通信失败：${safeRawErr}${hint}${safeStderr ? ` (${safeStderr})` : ''}`,
            sessionId,
          });
        }
      })();
    });
  },
};
