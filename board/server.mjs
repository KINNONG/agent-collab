import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../runtime/config.mjs';
import { exportRoomPng, normalizeExportPreset, normalizeExportTheme } from '../runtime/room-export.mjs';
import { buildRoomDetail, deriveRoomId, listRooms } from '../runtime/room-store.mjs';
import { buildAvatarDataUri } from './avatars.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONV_ID_RE = /^[0-9a-f-]{8,}$/i;

function readStatic(name) {
  return fs.readFileSync(path.join(__dirname, name), 'utf8');
}

function readOptionalAntigravitySwarm(conversationId) {
  if (!conversationId || !CONV_ID_RE.test(conversationId)) return { available: false, active: false, members: [], messages: [] };
  const appData = process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
  const swarmDir = path.join(appData, 'brain', conversationId, 'swarm');
  if (!fs.existsSync(swarmDir)) return { available: false, active: false, members: [], messages: [] };

  let members = [];
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(swarmDir, 'members.json'), 'utf8'));
    members = Array.isArray(raw) ? raw : Object.values(raw || {});
  } catch {}

  const messages = [];
  const boardFile = path.join(swarmDir, 'board.jsonl');
  if (fs.existsSync(boardFile)) {
    for (const line of fs.readFileSync(boardFile, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        messages.push(JSON.parse(line));
      } catch {}
    }
  }
  return { available: true, active: members.length > 0 || messages.length > 0, members, messages };
}

export function buildBoardPayload({ roomId = '', conversationId = '', dataDir } = {}) {
  const config = loadConfig(dataDir);
  const rooms = listRooms({ dataDir });
  let selectedRoomId = roomId;
  if (!selectedRoomId && conversationId) {
    const derived = deriveRoomId({ conversationId });
    if (rooms.some((r) => r.roomId === derived)) selectedRoomId = derived;
  }
  if (!selectedRoomId) selectedRoomId = rooms[0]?.roomId || '';

  const detail = selectedRoomId ? buildRoomDetail(selectedRoomId, config, { dataDir }) : null;
  const swarm = readOptionalAntigravitySwarm(conversationId);

  const avatars = { user: buildAvatarDataUri('user', '#64748b', { dataDir }) };
  for (const s of detail?.seats || []) {
    avatars[s.id] = buildAvatarDataUri(s.avatar || 'bot', s.color || '#60a5fa', { dataDir });
  }

  const digestSource = JSON.stringify({
    selectedRoomId,
    roomCount: rooms.length,
    tlLen: detail?.timeline?.length || 0,
    lastId: detail?.timeline?.at(-1)?.id || '',
    running: (detail?.runningCards || []).map((c) => `${c.jobId}:${c.status}:${Math.floor((c.durationMs || 0) / 3000)}`),
    swarmLen: swarm.messages.length,
  });
  const etag = createHash('sha1').update(digestSource).digest('hex').slice(0, 12);

  return {
    etag,
    selectedRoomId,
    conversationId,
    rooms,
    detail,
    swarm,
    avatars,
    hostUserName: config.host?.userName || '我',
  };
}

export function isAllowedHostHeader(hostHeader) {
  const h = String(hostHeader || '').trim().toLowerCase();
  if (!h) return false;
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(h);
}

export function isAllowedOriginHeader(originHeader, expectedPort) {
  if (!originHeader) return true;
  const o = String(originHeader).trim().toLowerCase();
  return o === `http://127.0.0.1:${expectedPort}` || o === `http://localhost:${expectedPort}`;
}

/**
 * Strictly verify request auth WITHOUT cookies (prevents cross-port cookie leakage on 127.0.0.1).
 * Page load GET / accepts ?t=<token>; API calls accept X-Board-Token header (or ?t=<token>).
 */
export function isAuthorizedRequest(urlObj, headers, expectedToken, { headerOnly = false } = {}) {
  if (!expectedToken) return true;
  const hTok = String(headers['x-board-token'] || headers['X-Board-Token'] || '');
  if (hTok && hTok === expectedToken) return true;
  if (headerOnly) return false;
  const qTok = urlObj.searchParams.get('t') || '';
  return qTok === expectedToken;
}

async function readJsonBody(req, maxBytes = 16 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) throw new Error('请求体过大');
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

export async function startBoardServer(options = {}) {
  const dataDir = options.dataDir;

  // Native Antigravity sidecar SDK mode (uses host-provided `sidecar_sdk`)
  if (
    !options.forceStandalone &&
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT &&
    process.env.ANTIGRAVITY_LS_ADDRESS &&
    process.env.ANTIGRAVITY_CSRF_TOKEN
  ) {
    let SidecarApp = null;
    let SidecarResponse = null;
    try {
      ({ SidecarApp, Response: SidecarResponse } = await import('sidecar_sdk'));
    } catch {}
    if (SidecarApp && SidecarResponse) {
      const noCache = { 'Cache-Control': 'no-store' };
      const app = new SidecarApp();
      app.page('/', () => new SidecarResponse(readStatic('index.html'), { contentType: 'text/html; charset=utf-8', headers: noCache }));
      app.api('/styles.css', () => new SidecarResponse(readStatic('styles.css'), { contentType: 'text/css; charset=utf-8', headers: noCache }), 'GET');
      app.api('/app.js', () => new SidecarResponse(readStatic('app.js'), { contentType: 'application/javascript; charset=utf-8', headers: noCache }), 'GET');
      app.api('/api/board', (data) => {
        const conv = data.conversationId || app.config?.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
        const payload = buildBoardPayload({ roomId: data.roomId || '', conversationId: conv, dataDir });
        if (data.etag && data.etag === payload.etag) return { unchanged: true, etag: payload.etag };
        return payload;
      }, 'GET');
      const onExport = async (data) => {
        const conv = data.conversationId || app.config?.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
        const payload = buildBoardPayload({ roomId: data.roomId || '', conversationId: conv, dataDir });
        if (!payload.detail) return { ok: false, error: '当前没有可导出的房间记录' };
        return await exportRoomPng({
          detail: payload.detail,
          preset: normalizeExportPreset(data.preset),
          theme: normalizeExportTheme(data.theme),
          filterSeat: String(data.filterSeat || 'all'),
          dataDir,
        });
      };
      app.api('/api/export', onExport, 'POST');
      app.api('/api/export', onExport, 'GET');
      app.run();
      return { mode: 'sidecar' };
    }
  }

  // Standalone secure localhost HTTP mode (zero cookies, header token + Host/Origin/CSP protection)
  const token = options.token !== undefined ? options.token : randomBytes(16).toString('hex');
  const requestedPort = Number(options.port ?? process.env.AGENT_COLLAB_PORT ?? 0);
  let boundPort = requestedPort;

  const server = http.createServer(async (req, res) => {
    try {
      if (!isAllowedHostHeader(req.headers.host)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden Host header' }));
        return;
      }

      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const secHeaders = {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none';",
      };

      if (url.pathname === '/styles.css') {
        res.writeHead(200, { ...secHeaders, 'Content-Type': 'text/css; charset=utf-8' });
        res.end(readStatic('styles.css'));
        return;
      }
      if (url.pathname === '/app.js') {
        res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(readStatic('app.js'));
        return;
      }

      if (url.pathname === '/' || url.pathname === '/index.html') {
        // index.html contains zero user data; all data endpoints strictly require X-Board-Token header
        res.writeHead(200, { ...secHeaders, 'Content-Type': 'text/html; charset=utf-8' });
        res.end(readStatic('index.html'));
        return;
      }

      if (url.pathname === '/api/board') {
        if (!isAuthorizedRequest(url, req.headers, token, { headerOnly: true })) {
          res.writeHead(401, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Unauthorized: X-Board-Token header required' }));
          return;
        }
        const payload = buildBoardPayload({
          roomId: url.searchParams.get('roomId') || '',
          conversationId: url.searchParams.get('conversationId') || '',
          dataDir,
        });
        const body = url.searchParams.get('etag') === payload.etag ? { unchanged: true, etag: payload.etag } : payload;
        res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
        return;
      }

      if (url.pathname === '/api/export') {
        if (req.method !== 'POST') {
          res.writeHead(405, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed: use POST' }));
          return;
        }
        if (!isAllowedOriginHeader(req.headers.origin, boundPort)) {
          res.writeHead(403, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Forbidden Origin header' }));
          return;
        }
        if (!isAuthorizedRequest(url, req.headers, token, { headerOnly: true })) {
          res.writeHead(401, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Unauthorized: X-Board-Token header required' }));
          return;
        }
        const body = await readJsonBody(req);
        const payload = buildBoardPayload({
          roomId: String(body.roomId || ''),
          conversationId: String(body.conversationId || ''),
          dataDir,
        });
        if (!payload.detail) {
          res.writeHead(400, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '当前没有可导出的房间记录' }));
          return;
        }
        const out = await exportRoomPng({
          detail: payload.detail,
          preset: normalizeExportPreset(body.preset),
          theme: normalizeExportTheme(body.theme),
          filterSeat: String(body.filterSeat || 'all'),
          dataDir,
        });
        res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(out));
        return;
      }

      res.writeHead(404, { ...secHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
    }
  });

  await new Promise((resolve) => server.listen(requestedPort, '127.0.0.1', resolve));
  const addr = server.address();
  boundPort = addr.port;
  const baseUrl = `http://127.0.0.1:${boundPort}`;
  const urlWithToken = token ? `${baseUrl}/?t=${token}` : `${baseUrl}/`;
  return { mode: 'standalone', server, port: boundPort, token, baseUrl, url: urlWithToken };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  startBoardServer().then((info) => {
    if (info.mode === 'standalone') {
      console.error(`[agent-collab] board listening on ${info.url}`);
    }
  });
}
