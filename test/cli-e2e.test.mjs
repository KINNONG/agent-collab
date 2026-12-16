import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { REPO_ROOT } from '../runtime/paths.mjs';

const execFileAsync = promisify(execFile);
const CLI = path.join(REPO_ROOT, 'bin', 'agent-collab.mjs');

async function runCli(args, envExtra = {}) {
  return await execFileAsync(process.execPath, [CLI, ...args], {
    env: { ...process.env, ...envExtra },
    timeout: 20000,
  });
}

test('CLI end-to-end: init -> cast -> run (--detach & wait) -> post -> read -> strict review fuse (P0-7/P0-9 guard)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-e2e-'));
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: body.model,
          choices: [{ message: { content: `MOCK_REPLY_FOR_${body.model}` } }],
        })
      );
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    const env = { AGENT_COLLAB_DATA_DIR: tmp };

    // 1. Non-interactive init pointing at mock OpenAI server
    const initOut = await runCli(
      [
        'init',
        '--non-interactive',
        '--template',
        'code',
        '--provider',
        'siliconflow',
        '--base-url',
        `http://127.0.0.1:${port}/v1`,
        '--api-key',
        'sk-test-e2e-1234567890abcdef',
        '--json',
      ],
      env
    );
    const initJson = JSON.parse(initOut.stdout);
    assert.equal(initJson.ok, true);
    assert.ok(initJson.config.seats.some((s) => s.id === 'deepseek'));

    // 2. Role switch via cast + rules generation with idempotent --append
    await runCli(['cast', '--scene', 'review', '--seat', 'kimi'], env);
    const rulesFile = path.join(tmp, 'AGENTS.md');
    fs.writeFileSync(rulesFile, '# User Original Rule\n', 'utf8');
    await runCli(['rules', '--append', '--out', rulesFile], env);
    await runCli(['rules', '--append', '--out', rulesFile], env);
    const rulesText = fs.readFileSync(rulesFile, 'utf8');
    assert.ok(rulesText.includes('# User Original Rule'));
    assert.ok(rulesText.includes('80% 单兵直干'));
    assert.equal(rulesText.split('<!-- agent-collab:rules:start -->').length - 1, 1);

    // 3. Detached run with missing seat fails immediately instead of returning fake ok (P0-7 guard)
    let badDetachRejected = false;
    try {
      await runCli(['run', 'nonexistent-seat', '--scene', 'plan', '--prompt', 'hi', '--detach'], env);
    } catch {
      badDetachRejected = true;
    }
    assert.equal(badDetachRejected, true);

    // 4. Valid detached task + wait
    const detOut = await runCli(
      [
        'run',
        'deepseek',
        '--scene',
        'plan',
        '--blind',
        '--room',
        'e2e-room',
        '--title',
        '端到端验证房间',
        '--prompt',
        '给出架构建议',
        '--detach',
        '--json',
      ],
      env
    );
    const detJson = JSON.parse(detOut.stdout);
    assert.equal(detJson.detached, true);
    assert.ok(detJson.jobId.startsWith('job_'));

    const waitOut = await runCli(['wait', detJson.jobId, '--timeout', '15', '--json'], env);
    const waitJson = JSON.parse(waitOut.stdout);
    assert.equal(waitJson.status, 'completed');
    assert.match(waitJson.reply, /MOCK_REPLY_FOR_/);

    // 5. Post decision & read room
    await runCli(['post', '--kind', 'decision', '--room', 'e2e-room', '--text', '拍板通过端到端测试'], env);
    const readOut = await runCli(['read', '--room', 'e2e-room', '--json'], env);
    const readJson = JSON.parse(readOut.stdout);
    assert.equal(readJson.decisions.length, 1);
    assert.equal(readJson.timeline.length, 2);

    // 6. P0-9 guard: non-numeric --round rejected
    let nanRejected = false;
    try {
      await runCli(['run', 'deepseek', '--scene', 'review', '--room', 'rev-room', '--round', 'abc', '--prompt', '审代码'], env);
    } catch (err) {
      nanRejected = String(err.stderr || err.message).includes('正整数');
    }
    assert.equal(nanRejected, true);

    // 7. P0-9 guard: stateful 2-round review fuse blocks 3rd call even when --round is omitted!
    await runCli(['run', 'deepseek', '--scene', 'review', '--room', 'rev-room', '--prompt', '第一轮审'], env);
    await runCli(['run', 'deepseek', '--scene', 'review', '--room', 'rev-room', '--prompt', '第二轮审'], env);
    let statefulFuseTriggered = false;
    try {
      await runCli(['run', 'deepseek', '--scene', 'review', '--room', 'rev-room', '--prompt', '偷偷跑第三轮'], env);
    } catch (err) {
      statefulFuseTriggered = String(err.stderr || err.message).includes('熔断');
    }
    assert.equal(statefulFuseTriggered, true);
  } finally {
    server.closeAllConnections();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI doctor --json emits structured remediation for missing CLI commands and missing API keys', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-doc-'));
  try {
    fs.writeFileSync(
      path.join(tmp, 'collab.config.json'),
      JSON.stringify({
        version: 1,
        template: 'code',
        providers: {
          'local-codebuddy': { type: 'acp', command: 'nonexistent-codebuddy-bin', agentId: 'codebuddy', args: ['--acp'] },
          'api-sf': { type: 'openai-compat', baseUrl: 'https://api.siliconflow.cn/v1', apiKey: 'env:MISSING_TEST_KEY' },
        },
        seats: [
          { id: 'codebuddy', name: 'CodeBuddy', provider: 'local-codebuddy', permission: 'write' },
          { id: 'deepseek', name: 'DeepSeek', provider: 'api-sf', model: 'deepseek-ai/DeepSeek-R1', permission: 'read-only' },
        ],
      }),
      'utf8'
    );

    const out = await runCli(['doctor', '--json'], { AGENT_COLLAB_DATA_DIR: tmp });
    const report = JSON.parse(out.stdout);
    assert.equal(report.prerequisites.node.ok, true);

    const cbSeat = report.seats.find((s) => s.id === 'codebuddy');
    assert.equal(cbSeat.ok, false);
    assert.equal(cbSeat.remediation.kind, 'install_cli');
    assert.equal(cbSeat.remediation.npmPackage, '@tencent-ai/codebuddy-code');
    assert.match(cbSeat.remediation.chinaMirrorCommand, /registry\.npmmirror\.com/);

    const dsSeat = report.seats.find((s) => s.id === 'deepseek');
    assert.equal(dsSeat.ok, false);
    assert.equal(dsSeat.remediation.kind, 'set_api_key');
    assert.equal(dsSeat.remediation.envKey, 'MISSING_TEST_KEY');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
