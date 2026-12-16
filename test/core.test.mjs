import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseCliArgs } from '../bin/agent-collab.mjs';
import { assignSceneSeat, buildAutoCastTeam } from '../runtime/caster.mjs';
import { loadConfig, saveConfig } from '../runtime/config.mjs';
import { loadLocalEnv, redactSecrets, saveLocalEnv } from '../runtime/paths.mjs';
import { appendRoomEvent, readRoomEvents, saveJobState, readJobState } from '../runtime/room-store.mjs';
import { buildSceneSystemPrompt, loadScenes } from '../runtime/scenes.mjs';

test('redactSecrets masks generic tokens, local .env secrets (including quotes/backslashes), and job/event metadata', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-core-'));
  try {
    const trickySecret = 'sec"quote\\slash-99887766';
    saveLocalEnv({ CUSTOM_KEY: trickySecret }, tmp);
    assert.equal(loadLocalEnv(tmp).CUSTOM_KEY, trickySecret);

    const fakeOaiToken = `sk-proj-${'x'.repeat(24)}`;
    const fakeGhToken = `ghp_${'a'.repeat(24)}`;
    const dirty = `Bearer ${fakeOaiToken} and ${trickySecret} and ${fakeGhToken}`;
    const clean = redactSecrets(dirty, { dataDir: tmp });
    assert.doesNotMatch(clean, /sk-proj-/);
    assert.doesNotMatch(clean, /99887766/);
    assert.doesNotMatch(clean, /ghp_aaaa/);

    // Guard P0-5: lastProgress, fallbackReason, and model are all redacted on persist
    saveJobState('j1', { lastProgress: `streaming ${trickySecret}`, model: `m-${trickySecret}` }, { dataDir: tmp });
    const j = readJobState('j1', { dataDir: tmp });
    assert.doesNotMatch(j.lastProgress, /99887766/);
    assert.doesNotMatch(j.model, /99887766/);

    appendRoomEvent('r1', { kind: 'ai_reply', fallbackReason: `err ${trickySecret}`, model: `m-${trickySecret}` }, { dataDir: tmp });
    const ev = readRoomEvents('r1', { dataDir: tmp })[0];
    assert.doesNotMatch(ev.fallbackReason, /99887766/);
    assert.doesNotMatch(ev.model, /99887766/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('loadScenes loads all 5 built-in scenes with round-2 review split and user overrides', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-scenes-'));
  try {
    const scenes = loadScenes(tmp);
    assert.equal(scenes.length, 5);
    const review = scenes.find((s) => s.id === 'review');
    assert.equal(review.maxRounds, 2);
    assert.ok(review.promptRound2.includes('轻量复核'));
    assert.ok(buildSceneSystemPrompt(review, 2).includes('第 2 轮复核补充要求'));

    const userScenes = path.join(tmp, 'scenes');
    fs.mkdirSync(userScenes, { recursive: true });
    fs.writeFileSync(
      path.join(userScenes, '06-copyedit.md'),
      '---\nid: copyedit\nno: 6\nname: 爆款文案审校\naccess: read\n---\n检查标题网感与逻辑。',
      'utf8'
    );
    const merged = loadScenes(tmp);
    assert.equal(merged.length, 6);
    assert.equal(merged.find((s) => s.id === 'copyedit').isUserCustom, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildAutoCastTeam expands 1 aggregator key into 3 heterogeneous read-only seats and leaves delegate unset (P0-6 guard)', () => {
  const { config } = buildAutoCastTeam({
    scanResult: { detectedAgents: [], detectedApiProviders: [] },
    apiSelections: [{ providerKey: 'siliconflow' }],
    template: 'content',
    userName: '创作者',
  });
  assert.equal(config.seats.length, 3);
  assert.deepEqual(config.seats.map((s) => s.id).sort(), ['deepseek', 'kimi', 'qwen']);
  assert.equal(config.singleModelNotice, '');
  assert.equal(config.sceneDefaults.delegate, undefined);
  assert.ok(config.sceneDefaults.plan);
  assert.ok(config.sceneDefaults.advise);
});

test('buildAutoCastTeam separates local and cloud trust boundaries and enforces exact ID match in cast (P0-6/P0-8 guard)', () => {
  const { config } = buildAutoCastTeam({
    scanResult: {
      detectedAgents: [
        { id: 'dsh', name: 'DeepSeek Harness', short: 'DeepSeek', driver: 'acp', profile: 'deepseek', supportsWrite: true, executable: '/bin/dsh' },
      ],
      detectedApiProviders: [],
    },
    apiSelections: [{ providerKey: 'siliconflow' }],
    template: 'code',
  });
  // Local seat must NOT auto-fallback to cloud API seats
  const dshSeat = config.seats.find((s) => s.id === 'dsh');
  assert.deepEqual(dshSeat.fallback, []);

  // Exact ID 'deepseek' must NOT be hijacked by earlier seat whose display name is 'DeepSeek'
  const castRes = assignSceneSeat(config, 'review', 'deepseek');
  assert.equal(castRes.sceneDefaults.review, 'deepseek');

  // Ambiguous display name shared by two seats (when neither ID equals that name) must throw
  config.seats[0].name = '同名席位';
  config.seats[1].name = '同名席位';
  assert.throws(() => assignSceneSeat(config, 'review', '同名席位'), /精确席位 ID/);

  // Cannot assign read-only seat to write scene 'delegate'
  assert.throws(() => assignSceneSeat(config, 'delegate', 'kimi'), /只读权限/);
});

test('buildAutoCastTeam single-vendor key notice and parseCliArgs boolean --blind=false', () => {
  const { config } = buildAutoCastTeam({
    scanResult: { detectedAgents: [], detectedApiProviders: [] },
    apiSelections: [{ providerKey: 'deepseek' }],
    template: 'code',
  });
  assert.equal(config.seats.length, 3);
  assert.ok(config.singleModelNotice.includes('共用'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-cfg-'));
  try {
    saveConfig(config, tmp);
    assert.equal(loadConfig(tmp).seats.length, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const parsed = parseCliArgs(['run', 'deepseek', '--blind=false', '--json=true']);
  assert.equal(parsed.flags.blind, false);
  assert.equal(parsed.flags.json, true);
});
