import fs from 'node:fs';
import path from 'node:path';
import { resolveProviderApiKey } from '../config.mjs';
import { redactSecrets } from '../paths.mjs';

function joinEndpoint(baseUrl, suffix) {
  return `${String(baseUrl || '').replace(/\/+$/, '')}${suffix}`;
}

export function readAttachedFilesContext(files = [], cwd = process.cwd(), maxBytes = 64 * 1024) {
  if (!files?.length) return '';
  let used = 0;
  const parts = [];
  for (const raw of files) {
    const abs = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
    if (!fs.existsSync(abs)) {
      parts.push(`--- 文件未找到: ${raw} ---`);
      continue;
    }
    try {
      const st = fs.statSync(abs);
      if (!st.isFile()) continue;
      const remain = maxBytes - used;
      if (remain <= 0) {
        parts.push(`--- 已达上下文体积上限，省略后续文件: ${raw} ---`);
        break;
      }
      const buf = fs.readFileSync(abs);
      const slice = buf.length > remain ? buf.subarray(0, remain) : buf;
      used += slice.length;
      const rel = path.relative(cwd, abs) || path.basename(abs);
      parts.push(`--- 文件: ${rel} (${buf.length} bytes) ---\n${slice.toString('utf8')}`);
    } catch (err) {
      parts.push(`--- 读取失败 ${raw}: ${err?.message || err} ---`);
    }
  }
  return parts.join('\n\n');
}

export const openaiCompatDriver = {
  type: 'openai-compat',
  capabilities: { write: false, resume: false, stream: false, web: false },

  async health(providerCfg, options = {}) {
    const baseUrl = providerCfg?.baseUrl;
    if (!baseUrl) return { ok: false, error: '未配置 baseUrl' };
    const apiKey = resolveProviderApiKey(providerCfg, options.dataDir);
    if (!apiKey && !providerCfg.optionalKey) {
      return { ok: false, error: `缺少环境变量 ${String(providerCfg.apiKey || '').replace(/^env:/, '') || 'API_KEY'}` };
    }
    if (options.probeNetwork) {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 5000);
      try {
        const headers = { ...(providerCfg.headers || {}) };
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
        const res = await fetch(joinEndpoint(baseUrl, '/models'), { method: 'GET', headers, signal: controller.signal });
        clearTimeout(t);
        if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
        return { ok: true, version: 'API 在线' };
      } catch (err) {
        clearTimeout(t);
        return { ok: false, error: err?.message || String(err) };
      }
    }
    return { ok: true, version: 'API 就绪' };
  },

  async run(job, emit = () => {}) {
    const { providerCfg, model, systemPrompt, prompt, files, cwd, timeoutSec = 300, maxOutputTokens = 4096, maxContextBytes = 64 * 1024, dataDir } = job;
    const baseUrl = providerCfg?.baseUrl;
    if (!baseUrl) {
      return { status: 'error', error: '未配置 OpenAI-compatible baseUrl', providerType: 'openai-compat' };
    }
    const apiKey = resolveProviderApiKey(providerCfg, dataDir);
    if (!apiKey && !providerCfg.optionalKey) {
      return {
        status: 'error',
        error: `未找到 API Key（请检查 ${String(providerCfg.apiKey || '').replace(/^env:/, '')}）`,
        providerType: 'openai-compat',
      };
    }

    const fileBlock = readAttachedFilesContext(files, cwd, maxContextBytes);
    const fullUserPrompt = fileBlock ? `${prompt}\n\n${fileBlock}` : prompt;
    const messages = [];
    if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
    messages.push({ role: 'user', content: fullUserPrompt });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(10, timeoutSec) * 1000);
    const started = Date.now();
    emit({ type: 'progress', text: `正在请求 ${model || 'API'}…` });

    try {
      const headers = {
        'Content-Type': 'application/json',
        ...(providerCfg.headers || {}),
      };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

      const res = await fetch(joinEndpoint(baseUrl, '/chat/completions'), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: model || 'deepseek-chat',
          messages,
          max_tokens: maxOutputTokens,
        }),
        signal: controller.signal,
      });

      const rawText = await res.text();
      clearTimeout(timer);
      if (!res.ok) {
        const safeErrBody = redactSecrets(rawText, { dataDir, extraSecrets: apiKey ? [apiKey] : [] });
        return {
          status: 'error',
          httpStatus: res.status,
          error: `API 请求失败 (HTTP ${res.status}): ${safeErrBody.slice(0, 300)}`,
          durationMs: Date.now() - started,
          model,
          providerType: 'openai-compat',
        };
      }

      let data;
      try {
        data = JSON.parse(rawText);
      } catch {
        const safeRaw = redactSecrets(rawText, { dataDir, extraSecrets: apiKey ? [apiKey] : [] });
        return {
          status: 'error',
          error: `API 返回了非 JSON 响应：${safeRaw.slice(0, 200)}`,
          durationMs: Date.now() - started,
          model,
          providerType: 'openai-compat',
        };
      }

      const msg = data?.choices?.[0]?.message || {};
      const content = typeof msg.content === 'string'
        ? msg.content.trim()
        : Array.isArray(msg.content)
          ? msg.content.map((c) => c?.text || '').join('').trim()
          : '';
      const reply = content || String(msg.reasoning_content || '').trim();
      emit({ type: 'reply', text: reply });

      return {
        status: 'completed',
        reply,
        changedFiles: [],
        usage: data?.usage || null,
        model: data?.model || model,
        durationMs: Date.now() - started,
        providerType: 'openai-compat',
      };
    } catch (err) {
      clearTimeout(timer);
      const isTimeout = err?.name === 'AbortError';
      return {
        status: isTimeout ? 'timeout' : 'error',
        error: isTimeout ? `请求超时（>${timeoutSec}s）` : (err?.message || String(err)),
        durationMs: Date.now() - started,
        model,
        providerType: 'openai-compat',
      };
    }
  },
};
