import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startBoardServer } from '../board/server.mjs';
import { buildAutoCastTeam } from '../runtime/caster.mjs';
import { saveConfig } from '../runtime/config.mjs';
import { REPO_ROOT } from '../runtime/paths.mjs';
import { buildExportFileName, buildExportHtml, exportRoomPng, findLocalBrowser } from '../runtime/room-export.mjs';
import { appendRoomEvent, buildRoomDetail } from '../runtime/room-store.mjs';

test('board server uses zero-cookie header auth, blocks cross-origin/DNS-rebinding, and rejects GET /api/export (P0-3/P0-4 guard)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-board-'));
  const { config } = buildAutoCastTeam({
    scanResult: { detectedAgents: [], detectedApiProviders: [] },
    apiSelections: [{ providerKey: 'siliconflow' }],
    template: 'code',
  });
  saveConfig(config, tmp);
  const fakeSecret = `sk-proj-${'s'.repeat(22)}`;
  appendRoomEvent(
    'demo-room',
    {
      kind: 'ai_reply',
      seatId: 'deepseek',
      seatName: 'DeepSeek',
      seatRole: '方案架构师',
      seatColor: '#5b8def',
      seatAvatar: 'owl',
      status: 'completed',
      reply: `绝不能泄露 ${fakeSecret}`,
    },
    { dataDir: tmp }
  );

  const started = await startBoardServer({ forceStandalone: true, port: 0, dataDir: tmp });
  try {
    // 1. Page load returns 200 with NO Set-Cookie (prevents cross-port cookie leak) AND works on F5 refresh without ?t=
    const rPage = await fetch(started.url);
    assert.equal(rPage.status, 200);
    assert.equal(rPage.headers.get('set-cookie'), null);
    assert.equal((await fetch(`${started.baseUrl}/`)).status, 200);

    // 2. Static CSS/JS load cleanly for browser
    assert.equal((await fetch(`${started.baseUrl}/styles.css`)).status, 200);
    assert.equal((await fetch(`${started.baseUrl}/app.js`)).status, 200);

    // 3. API rejects missing header AND query-only ?t= (header-only auth!)
    assert.equal((await fetch(`${started.baseUrl}/api/board`)).status, 401);
    assert.equal((await fetch(`${started.baseUrl}/api/board?t=${started.token}`)).status, 401);

    // 4. Spoofed Host header -> 403 (DNS rebinding protection)
    const r403 = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: started.port,
          path: '/api/board',
          headers: { Host: 'evil-rebind.example.com:8080', 'X-Board-Token': started.token },
        },
        (res) => resolve(res.statusCode)
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(r403, 403);

    // 5. Export rejects GET (405) and rejects foreign Origin (403)
    assert.equal(
      (await fetch(`${started.baseUrl}/api/export`, { headers: { 'X-Board-Token': started.token } })).status,
      405
    );
    assert.equal(
      (
        await fetch(`${started.baseUrl}/api/export`, {
          method: 'POST',
          headers: {
            'X-Board-Token': started.token,
            Origin: 'http://127.0.0.1:9999',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ roomId: 'demo-room' }),
        })
      ).status,
      403
    );

    // 6. Valid X-Board-Token header -> 200 & redacted secret
    const r200 = await fetch(`${started.baseUrl}/api/board`, { headers: { 'X-Board-Token': started.token } });
    assert.equal(r200.status, 200);
    const body = await r200.json();
    assert.equal(body.detail.seats.length, 4);
    assert.doesNotMatch(body.detail.timeline[0].reply, /sk-proj-ssss/);
    assert.match(body.detail.timeline[0].reply, /\[REDACTED\]/);
  } finally {
    started.server.closeAllConnections();
    started.server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('room-export sanitizes traversal params, produces unique filenames, blocks CSS injection, and renders 2x PNG (P0-3/P1 guard)', async () => {
  const f1 = buildExportFileName('标题', '../../evil', '../dark', 'all');
  const f2 = buildExportFileName('标题', '../../evil', '../dark', 'all');
  assert.doesNotMatch(f1, /[\\/]/);
  assert.match(f1, /_promo_dark_all_[0-9a-f]{6}\.png$/);
  assert.notEqual(f1, f2);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-exp-'));
  try {
    const { config } = buildAutoCastTeam({
      scanResult: { detectedAgents: [], detectedApiProviders: [] },
      apiSelections: [{ providerKey: 'siliconflow' }],
      template: 'code',
      userName: '队长',
    });
    saveConfig(config, tmp);
    appendRoomEvent('r1', { kind: 'room_meta', title: '国产异构三 AI 圆桌验收' }, { dataDir: tmp });
    appendRoomEvent(
      'r1',
      {
        kind: 'ai_reply',
        seatId: 'deepseek',
        seatName: 'DeepSeek',
        seatRole: '方案架构师',
        seatColor: 'red;background:url(https://evil.example/x)',
        seatAvatar: 'owl',
        model: 'DeepSeek-R1',
        durationMs: 14000,
        status: 'completed',
        blind: true,
        reply: '独立方案建议：零外部依赖 + ACP 协议。',
      },
      { dataDir: tmp }
    );
    appendRoomEvent(
      'r1',
      { kind: 'decision', seatId: 'user', seatName: '队长', text: '拍板通过！' },
      { dataDir: tmp }
    );

    const detail = buildRoomDetail('r1', config, { dataDir: tmp });
    const html = buildExportHtml({ detail, preset: '../../evil', theme: '../dark', dataDir: tmp });
    assert.doesNotMatch(html, /evil\.example/);
    assert.ok(html.includes('Content-Security-Policy'));
    assert.ok(html.includes('padding-right: 46px'));
    assert.ok(html.includes('padding-left: 46px'));

    if (findLocalBrowser()) {
      const res = await exportRoomPng({ detail, preset: '../../evil', theme: '../dark', dataDir: tmp });
      assert.equal(res.ok, true);
      assert.ok(res.filePath.startsWith(path.resolve(tmp, 'exports')));
      assert.ok(res.bytes > 10000);

      // Guard P0-3: explicit outputPath refuses overwriting existing file unless force=true
      await assert.rejects(
        () => exportRoomPng({ detail, outputPath: res.filePath, dataDir: tmp }),
        /已存在/
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('open-source hygiene guard: zero hardcoded personal machine/proxy/key patterns and zero npm dependencies (P0-11 guard)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.name, 'agent-collab');

  const forbidden = /DESKTOP-[A-Z0-9]{6,}|127\.0\.0\.1:789\d|C:\\Users\\Administrator\\|\bghp_[A-Za-z0-9]{20,}/i;
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name === '.git') continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (/\.(?:mjs|js|json|md|html|css|cmd)$/.test(ent.name)) {
        const text = fs.readFileSync(abs, 'utf8');
        // Exclude only the generic regex definition line itself
        const filtered = text.replace(/const forbidden = \/[^/]+\/i;/g, '');
        assert.equal(forbidden.test(filtered), false, `发现硬编码本机/私有敏感信息于：${abs}`);
      }
    }
  };
  walk(REPO_ROOT);
});
