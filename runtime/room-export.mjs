import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildAvatarDataUri } from '../board/avatars.mjs';
import { assertPathInsideDir, ensureDir, getDataPaths, redactSecrets } from './paths.mjs';

const execFileAsync = promisify(execFile);
const DEFAULT_WIDTH = 720;
const SAFE_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;

function cleanHexColor(raw, fallback = '#60a5fa') {
  return SAFE_COLOR_RE.test(String(raw || '').trim()) ? String(raw).trim() : fallback;
}

export function normalizeExportPreset(raw) {
  return raw === 'full' ? 'full' : 'promo';
}

export function normalizeExportTheme(raw) {
  return raw === 'light' ? 'light' : 'dark';
}

export function sanitizeExportSlug(raw, fallback = 'room') {
  const s = String(raw || '')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  return s || fallback;
}

export function buildExportFileName(title, preset = 'promo', theme = 'dark', filterSeat = 'all') {
  const cleanPreset = normalizeExportPreset(preset);
  const cleanTheme = normalizeExportTheme(theme);
  const cleanSeat = sanitizeExportSlug(filterSeat, 'all');
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
    '-',
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
    String(now.getSeconds()).padStart(2, '0'),
  ].join('');
  const uniq = randomBytes(3).toString('hex');
  return `${stamp}_${sanitizeExportSlug(title)}_${cleanPreset}_${cleanTheme}_${cleanSeat}_${uniq}.png`;
}

export function findLocalBrowser() {
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
          ]
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/usr/bin/microsoft-edge',
          ];

  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtSec(ms) {
  const s = Math.max(0, Math.round(Number(ms || 0) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60}s`;
}

function renderMdLite(raw, options = {}) {
  const safe = redactSecrets(String(raw || '').trim(), options);
  const limit = options.preset === 'full' ? 12000 : 2200;
  const clipped = safe.length > limit ? `${safe.slice(0, limit)}\n…（超长部分已截断，完整内容见本地房间日志）` : safe;
  return escapeHtml(clipped)
    .replace(/```[\w-]*\n([\s\S]*?)```/g, '<pre><code>$1</code></pre>')
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\n/g, '<br>');
}

export function buildExportHtml({ detail, preset = 'promo', theme = 'dark', filterSeat = 'all', width = DEFAULT_WIDTH, dataDir } = {}) {
  const cleanMode = normalizeExportPreset(preset);
  const isDark = normalizeExportTheme(theme) === 'dark';
  const redactOpts = { dataDir, preset: cleanMode };
  const seats = Array.isArray(detail?.seats) ? detail.seats : [];
  const seatMap = new Map(seats.map((s) => [s.id, s]));
  const decisions = Array.isArray(detail?.decisions) ? detail.decisions : [];
  const timeline = (Array.isArray(detail?.timeline) ? detail.timeline : [])
    .filter((it) => cleanMode === 'full' || it.kind !== 'host_dispatch')
    .filter((it) => filterSeat === 'all' || it.seatId === filterSeat);

  const safeTitle = redactSecrets(detail?.title || 'Agent Collab', redactOpts);

  const seatsHtml = seats
    .map((s) => {
      const color = cleanHexColor(s.color);
      const av = buildAvatarDataUri(s.avatar || 'bot', color, { dataDir });
      const name = redactSecrets(s.name || s.id, redactOpts);
      const role = redactSecrets(s.roleTitle || '', redactOpts);
      return `<div class="seat-pill"><img class="seat-av" src="${av}" alt="${escapeHtml(name)}"><span>${escapeHtml(name)}</span>${role ? `<span class="seat-sub">· ${escapeHtml(role)}</span>` : ''}</div>`;
    })
    .join('');

  const decHtml = decisions.length
    ? `<section class="decisions"><div class="sec-label">已拍板 (${decisions.length})</div>${decisions
        .map((d) => `<div class="dec-item">• ${escapeHtml(redactSecrets(d.text || '', redactOpts))}</div>`)
        .join('')}</section>`
    : '';

  const rowsHtml = timeline
    .map((it) => {
      const isUser = it.seatId === 'user' || it.kind === 'user_message' || it.kind === 'decision';
      const seat = seatMap.get(it.seatId) || {};
      const color = isUser ? '#64748b' : cleanHexColor(it.seatColor || seat.color);
      const avatarKey = isUser ? 'user' : it.seatAvatar || seat.avatar || 'bot';
      const name = redactSecrets(it.seatName || seat.name || (isUser ? '我' : it.seatId || 'AI'), redactOpts);
      const role = redactSecrets(it.seatRole || seat.roleTitle || '', redactOpts);
      const av = buildAvatarDataUri(avatarKey, color, { dataDir });
      const badges = [];
      if (role) badges.push(`<span class="badge">${escapeHtml(role)}</span>`);
      if (it.kind === 'decision') badges.push('<span class="badge warn">拍板</span>');
      if (it.blind) badges.push('<span class="badge">双盲</span>');
      if (it.fallbackFrom) badges.push('<span class="badge warn">已降级</span>');
      if (it.status === 'error' || it.status === 'timeout') badges.push('<span class="badge err">异常</span>');

      const safeModel = redactSecrets(it.model || '', redactOpts);
      const meta = [safeModel, it.durationMs > 0 ? fmtSec(it.durationMs) : ''].filter(Boolean).join(' · ');
      const body = it.reply || it.text || it.error || '';
      const bubbleTitle = it.title && it.kind === 'host_post'
        ? `<div class="bubble-title">${escapeHtml(redactSecrets(it.title, redactOpts))}</div>`
        : '';
      return `<article class="msg-row${isUser ? ' is-user' : ''}" style="--seat-color:${color}">
        <img class="msg-av" src="${av}" alt="${escapeHtml(name)}">
        <div class="msg-col">
          <div class="msg-head">
            <div class="msg-who"><span class="who-name">${escapeHtml(name)}</span>${badges.join('')}</div>
            ${meta ? `<span class="msg-meta">${escapeHtml(meta)}</span>` : ''}
          </div>
          <div class="bubble${isUser ? ' is-user' : ''}${it.status === 'error' ? ' is-err' : ''}">
            ${bubbleTitle}
            <div class="msg-body">${renderMdLite(body, redactOpts)}</div>
          </div>
        </div>
      </article>`;
    })
    .join('');

  return `<!doctype html>
<html lang="zh-CN" data-theme="${isDark ? 'dark' : 'light'}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline';">
<meta name="viewport" content="width=${width},initial-scale=1">
<title>${escapeHtml(safeTitle)}</title>
<style>
  :root {
    --outer: ${isDark ? '#090b0f' : '#eef2f7'};
    --bg: ${isDark ? '#0e1014' : '#ffffff'};
    --fg: ${isDark ? '#eef2f7' : '#0f172a'};
    --muted: ${isDark ? '#8b96a9' : '#64748b'};
    --line: ${isDark ? 'rgba(255,255,255,0.09)' : 'rgba(15,23,42,0.09)'};
    --pill: ${isDark ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.05)'};
    --code: ${isDark ? 'rgba(0,0,0,0.32)' : 'rgba(15,23,42,0.06)'};
    --b-base: ${isDark ? '#171b22' : '#f5f7fb'};
    --b-user: ${isDark ? '#1d2330' : '#eef2f7'};
    --b-err: ${isDark ? 'rgba(239,68,68,0.14)' : 'rgba(220,38,38,0.08)'};
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; width: ${width}px; background: var(--outer); color: var(--fg);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    line-height: 1.64;
  }
  .frame { padding: 18px; }
  .canvas { background: var(--bg); border: 1px solid var(--line); border-radius: 16px; padding: 20px 22px 18px; }
  .hero { display: flex; align-items: center; justify-content: space-between; padding-bottom: 12px; border-bottom: 1px solid var(--line); }
  .hero h1 { margin: 0; font-size: 17px; font-weight: 700; }
  .hero-tag { font-size: 11px; color: var(--muted); background: var(--pill); padding: 2px 9px; border-radius: 999px; }
  .seats { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; padding: 12px 0 14px; border-bottom: 1px solid var(--line); margin-bottom: 16px; }
  .seat-pill { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px 3px 4px; background: var(--pill); border-radius: 999px; font-size: 12px; font-weight: 600; }
  .seat-av { width: 22px; height: 22px; border-radius: 50%; display: block; }
  .seat-sub { font-weight: 500; color: var(--muted); font-size: 11px; }
  .decisions { background: rgba(245,158,11,0.11); border-radius: 11px; padding: 10px 14px; margin-bottom: 16px; }
  .sec-label { font-size: 11.5px; font-weight: 700; color: ${isDark ? '#fbbf24' : '#b45309'}; margin-bottom: 3px; }
  .dec-item { font-size: 12.5px; }
  .feed { display: flex; flex-direction: column; gap: 16px; }
  .msg-row { display: flex; align-items: flex-start; gap: 12px; padding-right: 46px; }
  .msg-row.is-user { flex-direction: row-reverse; padding-right: 0; padding-left: 46px; }
  .msg-row.is-user .msg-col { align-items: flex-end; }
  .msg-row.is-user .msg-head { justify-content: flex-end; }
  .msg-av { width: 34px; height: 34px; border-radius: 50%; flex-shrink: 0; margin-top: 2px; }
  .msg-col { display: flex; flex-direction: column; flex: 1; min-width: 0; align-items: flex-start; }
  .msg-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; margin-bottom: 5px; }
  .msg-who { display: inline-flex; align-items: center; gap: 6px; }
  .who-name { font-size: 13px; font-weight: 700; color: var(--seat-color, var(--fg)); }
  .msg-row.is-user .who-name { color: var(--fg); }
  .badge { font-size: 10.5px; font-weight: 600; padding: 1px 7px; border-radius: 999px; background: var(--pill); color: var(--muted); }
  .badge.warn { background: rgba(245,158,11,0.14); color: ${isDark ? '#fbbf24' : '#b45309'}; }
  .badge.err { background: var(--b-err); color: ${isDark ? '#f87171' : '#dc2626'}; }
  .msg-meta { font-family: Consolas, ui-monospace, monospace; font-size: 11px; color: var(--muted); }
  .bubble {
    border-radius: 4px 16px 16px 16px; padding: 11px 16px; width: fit-content; max-width: 100%;
    background: color-mix(in srgb, var(--b-base) 91%, var(--seat-color, #60a5fa) 9%);
  }
  .bubble.is-user { background: var(--b-user); border-radius: 16px 4px 16px 16px; }
  .bubble.is-err { background: var(--b-err); }
  .bubble-title { font-size: 13.5px; font-weight: 700; margin-bottom: 4px; }
  .msg-body { font-size: 13.5px; word-break: break-word; }
  .msg-body code { font-family: Consolas, ui-monospace, monospace; font-size: 12px; background: var(--code); padding: 1px 5px; border-radius: 4px; }
  .msg-body pre { background: var(--code); padding: 9px 11px; border-radius: 8px; overflow-x: auto; font-size: 12px; }
  .footer { margin-top: 18px; padding-top: 11px; border-top: 1px solid var(--line); display: flex; justify-content: space-between; font-size: 11px; color: var(--muted); }
</style>
</head>
<body>
  <div class="frame">
    <div class="canvas">
      <header class="hero"><h1>${escapeHtml(safeTitle)}</h1><span class="hero-tag">Agent Collab · ${seats.length} 席位</span></header>
      <div class="seats">${seatsHtml}</div>
      ${decHtml}
      <main class="feed">${rowsHtml || '<div style="color:var(--muted);text-align:center;padding:24px 0">暂无消息</div>'}</main>
      <footer class="footer"><span>Agent Collab · One Group Chat for All Your AI Agents</span><span>${new Date().toLocaleDateString('zh-CN')}</span></footer>
    </div>
  </div>
</body>
</html>`;
}

export async function exportRoomPng({
  detail,
  preset = 'promo',
  theme = 'dark',
  filterSeat = 'all',
  width = DEFAULT_WIDTH,
  dataDir,
  outputPath,
  force = false,
} = {}) {
  const browser = findLocalBrowser();
  if (!browser) {
    throw new Error('未在本机找到 Chrome 或 Edge 浏览器，无法导出 PNG 长图（请确认已安装 Chrome 或 Windows Edge）。');
  }
  const cleanPreset = normalizeExportPreset(preset);
  const cleanTheme = normalizeExportTheme(theme);
  const { exportsDir } = getDataPaths(dataDir);
  ensureDir(exportsDir);

  let outFile;
  if (outputPath) {
    outFile = path.resolve(outputPath);
    if (fs.existsSync(outFile) && !force) {
      throw new Error(`目标导出文件已存在（${outFile}），为防覆盖已拒绝写入；如需覆盖请传入 --force。`);
    }
  } else {
    const fileName = buildExportFileName(detail?.title || detail?.roomId, cleanPreset, cleanTheme, filterSeat);
    outFile = assertPathInsideDir(path.join(exportsDir, fileName), exportsDir);
  }
  ensureDir(path.dirname(outFile));

  const html = buildExportHtml({ detail, preset: cleanPreset, theme: cleanTheme, filterSeat, width, dataDir });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-collab-exp-'));
  const htmlFile = path.join(tmpDir, 'export.html');
  const profileDir = path.join(tmpDir, 'profile');
  fs.writeFileSync(htmlFile, html, 'utf8');

  try {
    const timeline = Array.isArray(detail?.timeline) ? detail.timeline : [];
    const decCount = Array.isArray(detail?.decisions) ? detail.decisions.length : 0;
    const seatRows = Math.max(1, Math.ceil((detail?.seats?.length || 1) / 3));
    const msgHeight = timeline.reduce((sum, it) => {
      const txt = String(it.reply || it.text || it.error || '');
      const nl = (txt.match(/\n/g) || []).length;
      const wrapped = Math.ceil(txt.length / 32) + nl;
      return sum + 92 + wrapped * 23;
    }, 0);
    const rawEst = 210 + seatRows * 38 + (decCount ? 48 + decCount * 36 : 0) + msgHeight;
    const estHeight = Math.min(12000, Math.max(460, rawEst));
    const truncated = rawEst > 12000;
    const url = `file:///${htmlFile.replace(/\\/g, '/')}`;

    await execFileAsync(
      browser,
      [
        '--headless=new',
        '--disable-gpu',
        '--disable-extensions',
        '--disk-cache-size=1',
        '--media-cache-size=1',
        '--hide-scrollbars',
        `--user-data-dir=${profileDir}`,
        `--window-size=${width},${estHeight}`,
        '--force-device-scale-factor=2',
        `--screenshot=${outFile}`,
        url,
      ],
      { timeout: 30000 }
    );
    const stat = fs.statSync(outFile);
    return { ok: true, filePath: outFile, bytes: stat.size, browser, truncated };
  } finally {
    for (let i = 0; i < 5; i++) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 120));
      }
    }
  }
}
