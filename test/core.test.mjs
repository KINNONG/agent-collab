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
import { generateTeamRules, RULES_END_MARKER, RULES_START_MARKER, upsertRulesIntoFile } from '../runtime/rules-gen.mjs';
import {
  buildInstallRecipe,
  buildSeatRemediation,
  checkPrerequisites,
  loadAgentRegistry,
  scanEnvironment,
} from '../runtime/scanner.mjs';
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

test('loadScenes loads all 6 built-in scenes (including 06-copy) with round-2 review split and user overrides', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-scenes-'));
  try {
    const scenes = loadScenes(tmp);
    assert.equal(scenes.length, 6);
    assert.ok(scenes.some((s) => s.id === 'copy'));
    const review = scenes.find((s) => s.id === 'review');
    assert.equal(review.maxRounds, 2);
    assert.ok(review.promptRound2.includes('轻量复核'));
    assert.ok(buildSceneSystemPrompt(review, 2).includes('第 2 轮复核补充要求'));

    const userScenes = path.join(tmp, 'scenes');
    fs.mkdirSync(userScenes, { recursive: true });
    fs.writeFileSync(
      path.join(userScenes, '07-copyedit.md'),
      '---\nid: copyedit\nno: 7\nname: 爆款文案审校\naccess: read\n---\n检查标题网感与逻辑。',
      'utf8'
    );
    const merged = loadScenes(tmp);
    assert.equal(merged.length, 7);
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
  assert.equal(config.sceneDefaults.copy, 'kimi');
});

test('generateTeamRules produces personalized 80/20 playbook and upsertRulesIntoFile updates idempotently', () => {
  const { config } = buildAutoCastTeam({
    scanResult: { detectedAgents: [], detectedApiProviders: [] },
    apiSelections: [{ providerKey: 'siliconflow' }],
    template: 'code',
    userName: '队长',
  });
  const md = generateTeamRules(config);
  assert.ok(md.includes('80% 单兵直干'));
  assert.ok(md.includes('--scene copy'));
  assert.ok(md.includes('--scene plan --blind'));
  assert.ok(!md.includes('--scene delegate'), 'read-only API team must not emit delegate rule');

  const cursorRule = generateTeamRules(config, { format: 'cursor' });
  assert.ok(cursorRule.startsWith('---\ndescription:'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-rules-'));
  try {
    const target = path.join(tmp, 'AGENTS.md');
    fs.writeFileSync(target, '# My Existing Rules\n\nKeep me intact.\n', 'utf8');
    const r1 = upsertRulesIntoFile(target, md);
    assert.equal(r1.updatedExistingBlock, false);
    const firstContent = fs.readFileSync(target, 'utf8');
    assert.ok(firstContent.includes('# My Existing Rules'));
    assert.ok(firstContent.includes(RULES_START_MARKER));
    assert.ok(firstContent.includes(RULES_END_MARKER));

    // Re-running upsert replaces ONLY the managed block without duplicating it
    const r2 = upsertRulesIntoFile(target, md.replace('队长', '新队长'));
    assert.equal(r2.updatedExistingBlock, true);
    const secondContent = fs.readFileSync(target, 'utf8');
    assert.ok(secondContent.includes('Keep me intact.'));
    assert.ok(secondContent.includes('新队长'));
    assert.equal(secondContent.split(RULES_START_MARKER).length - 1, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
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

test('missing-command guidance: registry recipes, prerequisites, desktop companion detection, and doctor remediation', () => {
  const registry = loadAgentRegistry();
  for (const agent of registry.agents) {
    assert.ok(agent.install?.docsUrl, `agent ${agent.id} must declare install.docsUrl`);
    assert.ok(agent.install?.note, `agent ${agent.id} must declare install.note`);
  }

  const dshDef = registry.agents.find((a) => a.id === 'dsh');
  const dshOnNode20 = buildInstallRecipe(dshDef, { nodeMajor: 20, hasNpm: true });
  assert.equal(dshOnNode20.command, 'npm install -g @deepseek-ai/dsh');
  assert.match(dshOnNode20.chinaMirrorCommand, /registry\.npmmirror\.com/);
  assert.equal(dshOnNode20.nodeTooOld, true);

  const dshOnNode22 = buildInstallRecipe(dshDef, { nodeMajor: 22, hasNpm: false });
  assert.equal(dshOnNode22.nodeTooOld, false);
  assert.equal(dshOnNode22.needsNpm, true);

  const badPrereq = checkPrerequisites({ nodeVersion: 'v18.19.0', hasNpm: false, hasGit: false, disableFsProbe: true });
  assert.equal(badPrereq.node.ok, false);
  assert.equal(badPrereq.npm.ok, false);
  assert.equal(badPrereq.git.optional, true);

  const goodPrereq = checkPrerequisites({ nodeVersion: 'v22.20.0', hasNpm: true, hasGit: true, disableFsProbe: true });
  assert.equal(goodPrereq.node.ok, true);
  assert.equal(goodPrereq.npm.ok, true);

  // Simulated desktop WorkBuddy installation without codebuddy CLI must emit companionHints
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-home-'));
  try {
    fs.mkdirSync(path.join(tmpHome, 'AppData', 'Local', 'Programs', 'WorkBuddy'), { recursive: true });
    const scanRes = scanEnvironment({
      dataDir: tmpHome,
      homeDir: tmpHome,
      envPath: '',
      localEnv: {},
      procEnv: {},
      nodeVersion: 'v22.20.0',
      hasNpm: true,
    });
    const wbHint = scanRes.companionHints.find((h) => h.agentId === 'codebuddy');
    assert.ok(wbHint, 'expected WorkBuddy desktop hint when codebuddy CLI is missing');
    assert.equal(wbHint.installRecipe.npmPackage, '@tencent-ai/codebuddy-code');
    assert.equal(wbHint.installRecipe.command, 'npm install -g @tencent-ai/codebuddy-code');
    assert.equal(wbHint.installRecipe.login.cmd, 'codebuddy');
    assert.ok(scanRes.zeroInstallAlternative.includes('API Key'));

    // Seat remediation covers missing CLI, auth login, and missing API key
    const remInstall = buildSeatRemediation(
      { id: 'codebuddy', name: 'CodeBuddy' },
      { type: 'acp', command: 'codebuddy', agentId: 'codebuddy' },
      { ok: false, error: '未找到命令：codebuddy' },
      { agentRegistry: registry, prerequisites: goodPrereq }
    );
    assert.equal(remInstall.kind, 'install_cli');
    assert.equal(remInstall.npmPackage, '@tencent-ai/codebuddy-code');

    const remLogin = buildSeatRemediation(
      { id: 'codebuddy', name: 'CodeBuddy' },
      { type: 'acp', command: 'codebuddy', agentId: 'codebuddy' },
      { ok: false, error: 'Authentication required' },
      { agentRegistry: registry, prerequisites: goodPrereq }
    );
    assert.equal(remLogin.kind, 'login');
    assert.equal(remLogin.login.cmd, 'codebuddy');

    const remKey = buildSeatRemediation(
      { id: 'deepseek', name: 'DeepSeek' },
      { type: 'openai-compat', baseUrl: 'https://api.siliconflow.cn/v1', apiKey: 'env:SILICONFLOW_API_KEY' },
      { ok: false, error: '缺少环境变量 SILICONFLOW_API_KEY' },
      { agentRegistry: registry, prerequisites: goodPrereq }
    );
    assert.equal(remKey.kind, 'set_api_key');
    assert.equal(remKey.envKey, 'SILICONFLOW_API_KEY');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
