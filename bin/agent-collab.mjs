#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { startBoardServer } from '../board/server.mjs';
import { assignSceneSeat, buildAutoCastTeam, recommendHostNote } from '../runtime/caster.mjs';
import { findSeat, loadConfig, saveConfig } from '../runtime/config.mjs';
import { createDriverRegistry, executeSeatWithFallback } from '../runtime/drivers/index.mjs';
import { ensureDir, getDataPaths, redactSecrets, saveLocalEnv, writeTextAtomic } from '../runtime/paths.mjs';
import { exportRoomPng, findLocalBrowser } from '../runtime/room-export.mjs';
import { generateTeamRules, upsertRulesIntoFile } from '../runtime/rules-gen.mjs';
import {
  appendRoomEvent,
  buildRoomDetail,
  buildSharedContextText,
  countRecentReviewRounds,
  deriveRoomId,
  listRooms,
  readJobState,
  saveJobState,
} from '../runtime/room-store.mjs';
import { buildSeatRemediation, loadAgentRegistry, loadProfilesRegistry, scanEnvironment } from '../runtime/scanner.mjs';
import { buildSceneSystemPrompt, getScene, loadScenes } from '../runtime/scenes.mjs';

const __filename = fileURLToPath(import.meta.url);

const BOOL_FLAGS = new Set([
  'json',
  'blind',
  'share-context',
  'detach',
  'no-fallback',
  'no-open',
  'non-interactive',
  'probe-network',
  'reset-review',
  'force',
  'append',
  'help',
  'h',
]);

function parseBoolValue(raw) {
  const s = String(raw).trim().toLowerCase();
  if (s === 'false' || s === '0' || s === 'no') return false;
  if (s === 'true' || s === '1' || s === 'yes') return true;
  return Boolean(raw);
}

export function parseCliArgs(argv) {
  const args = [...argv];
  const command = args[0] && !args[0].startsWith('-') ? args.shift() : 'help';
  const flags = {};
  const positionals = [];

  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (!tok.startsWith('-')) {
      positionals.push(tok);
      continue;
    }
    const eq = tok.indexOf('=');
    if (eq !== -1) {
      const k = tok.slice(tok.startsWith('--') ? 2 : 1, eq);
      const rawVal = tok.slice(eq + 1);
      flags[k] = BOOL_FLAGS.has(k) ? parseBoolValue(rawVal) : rawVal;
    } else {
      const k = tok.slice(tok.startsWith('--') ? 2 : 1);
      const next = args[i + 1];
      if (BOOL_FLAGS.has(k) || next === undefined || next.startsWith('--')) {
        flags[k] = true;
      } else {
        flags[k] = next;
        i += 1;
      }
    }
  }
  return { command, flags, positionals };
}

function parseStrictPositiveInt(raw, flagName) {
  const s = String(raw ?? '').trim();
  if (!/^[1-9]\d*$/.test(s)) {
    throw new Error(`参数 --${flagName} 必须是正整数，当前收到：${raw}`);
  }
  return Number(s);
}

async function readTextInput(flags, positionals, key = 'prompt', fileKey = 'prompt-file') {
  if (flags[fileKey] && flags[fileKey] !== true) {
    const abs = path.resolve(String(flags[fileKey]));
    if (!fs.existsSync(abs)) throw new Error(`文件不存在：${abs}`);
    return fs.readFileSync(abs, 'utf8').trim();
  }
  if (flags[key] && flags[key] !== true) return String(flags[key]).trim();
  if (positionals.length > 0) return positionals.join(' ').trim();
  if (!process.stdin.isTTY) {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    return Buffer.concat(chunks).toString('utf8').trim();
  }
  return '';
}

function splitCsv(raw) {
  if (!raw || raw === true) return [];
  return String(raw).split(',').map((s) => s.trim()).filter(Boolean);
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {}
}

function printRoster(cfg, hostNote) {
  console.log(`\n🎭 Agent Collab 当前团队班底（模板：${cfg.template}）`);
  console.log(`- 主控总导演：${cfg.host.name}（用户显示名：${cfg.host.userName}）`);
  if (hostNote) console.log(`  说明：${hostNote}`);
  if (!cfg.seats.length) {
    console.log('- ⚠️ 暂未发现任何外部席位。请重新运行 `agent-collab init --provider siliconflow --api-key <你的Key>` 或先安装一个本地 Agent 工具。');
    return;
  }
  for (const s of cfg.seats) {
    const prov = cfg.providers[s.provider];
    const via = prov ? `${prov.type}${s.model ? ` / ${s.model}` : ''}` : s.provider;
    console.log(`- ${s.name} [${s.id}] · ${s.roleTitle || '协作席位'}（${via} | 权限: ${s.permission}）`);
    if (s.reason) console.log(`  分岗依据：${s.reason}`);
  }
  if (cfg.singleModelNotice) {
    console.log(`\n💡 提示：${cfg.singleModelNotice}`);
  }
  console.log('\n📌 场景默认分工：');
  for (const [sc, seatId] of Object.entries(cfg.sceneDefaults || {})) {
    const seat = cfg.seats.find((s) => s.id === seatId);
    console.log(`  - ${sc} -> ${seat ? `${seat.name} (${seat.id})` : seatId}`);
  }
  if (!cfg.sceneDefaults?.delegate) {
    console.log('  - delegate -> （当前无写权限席位；如需代码派活请接入 Codex / Claude / CodeBuddy / DeepSeek Harness）');
  }
}

async function cmdScan(flags, dataDir) {
  const res = scanEnvironment({ dataDir });
  const hostNote = recommendHostNote(res.detectedAgents);
  if (flags.json) {
    console.log(JSON.stringify({ ...res, hostRecommendation: hostNote }, null, 2));
    return;
  }
  console.log(`🔍 本机环境扫描（Node ${res.nodeVersion} · ${res.platform}）`);
  if (!res.prerequisites.node.ok) {
    console.log(`- ⚠️ Node.js 版本过低（需 >= ${res.prerequisites.node.minMajor}）：${res.prerequisites.node.install.note}`);
  }
  if (!res.prerequisites.npm.ok) {
    console.log(`- ⚠️ 未检测到 npm：${res.prerequisites.npm.note}`);
  }
  console.log(`- 主控建议：${hostNote}`);
  console.log(`\n已发现本机 Agent（${res.detectedAgents.length} 个）：`);
  if (!res.detectedAgents.length) {
    console.log('  （未检测到外部 CLI/ACP 工具，可通过 `agent-collab init` 填 1 个国内 API Key 秒建异构群聊）');
  } else {
    for (const a of res.detectedAgents) {
      console.log(`  ✅ ${a.name} [${a.id}] (${a.driver}) -> ${a.executable}`);
    }
  }
  if (res.companionHints.length > 0) {
    console.log(`\n💡 发现已装桌面端但缺少配套命令行（补装即可直接复用现有额度）：`);
    for (const h of res.companionHints) {
      console.log(`  - ${h.agentName} [${h.agentId}]：${h.reason}`);
      if (h.installRecipe?.command) {
        console.log(`    安装命令：${h.installRecipe.command}`);
        if (h.installRecipe.chinaMirrorCommand) {
          console.log(`    国内镜像：${h.installRecipe.chinaMirrorCommand}`);
        }
      } else if (h.installRecipe?.docsUrl) {
        console.log(`    官方指引：${h.installRecipe.docsUrl}`);
      }
      if (h.installRecipe?.login?.cmd) {
        console.log(`    首次登录：${h.installRecipe.login.cmd}（${h.installRecipe.login.note}）`);
      }
    }
  }
  console.log(`\n已配置 API Key（${res.detectedApiProviders.length} 个）：`);
  if (!res.detectedApiProviders.length) {
    console.log('  （暂未检测到 API Key，推荐硅基流动 / 火山方舟 / DeepSeek / OpenRouter）');
  } else {
    for (const p of res.detectedApiProviders) {
      console.log(`  🔑 ${p.label} [${p.id}] (${p.source})`);
    }
  }
  if (!res.detectedAgents.length && !res.detectedApiProviders.length) {
    console.log(`\n🌱 小白零安装提示：${res.zeroInstallAlternative}`);
  }
}

async function cmdInit(flags, dataDir) {
  const scanResult = scanEnvironment({ dataDir });
  const profiles = loadProfilesRegistry();
  let template = typeof flags.template === 'string' ? flags.template : 'code';
  let userName = typeof flags.user === 'string' ? flags.user : '我';
  let hostName = typeof flags.host === 'string' ? flags.host : '主控助手';
  const apiSelections = [];

  if (flags['non-interactive'] || flags.provider || flags['base-url']) {
    if (flags.provider && flags.provider !== true) {
      const keyName = String(flags.provider).trim();
      const preset = profiles.apiProviders?.[keyName];
      const envKey = String(flags['env-key'] || preset?.envKey || 'CUSTOM_OPENAI_API_KEY');
      if (flags['api-key'] && flags['api-key'] !== true) {
        saveLocalEnv({ [envKey]: String(flags['api-key']) }, dataDir);
      }
      apiSelections.push({
        providerKey: keyName,
        baseUrl: typeof flags['base-url'] === 'string' ? flags['base-url'] : preset?.baseUrl,
        envKey,
        model: typeof flags.model === 'string' ? flags.model : undefined,
      });
    } else if (typeof flags['base-url'] === 'string') {
      const envKey = String(flags['env-key'] || 'CUSTOM_OPENAI_API_KEY');
      if (flags['api-key'] && flags['api-key'] !== true) {
        saveLocalEnv({ [envKey]: String(flags['api-key']) }, dataDir);
      }
      apiSelections.push({
        providerKey: 'custom',
        baseUrl: flags['base-url'],
        envKey,
        model: typeof flags.model === 'string' ? flags.model : 'deepseek-chat',
      });
    }
  } else if (process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      console.log('\n🚀 Agent Collab 智能建群向导（约 1 分钟，自动帮你分配各模型岗位）\n');
      console.log('1) 写代码 / 做产品研发（默认）\n2) 写内容 / 自媒体 / 商业策划\n3) 调研 / 商业分析 / 决策参谋');
      const tAns = (await rl.question('你平时主要拿 AI 干嘛？[1/2/3，默认 1]：')).trim();
      template = tAns === '2' ? 'content' : tAns === '3' ? 'research' : 'code';

      const uAns = (await rl.question('群聊里怎么称呼你？[默认 我]：')).trim();
      if (uAns) userName = uAns;

      console.log(`\n已自动扫描到本机 ${scanResult.detectedAgents.length} 个 Agent 工具，${scanResult.detectedApiProviders.length} 个 API Key。`);
      if (scanResult.detectedAgents.length < 2 && scanResult.detectedApiProviders.length === 0) {
        console.log('\n推荐接入一个 API 平台（1 个聚合 Key 即可自动拉起 DeepSeek + Kimi + Qwen 三人异构群）：');
        const keys = ['siliconflow', 'deepseek', 'moonshot', 'dashscope', 'zhipu', 'openrouter', 'ollama'];
        keys.forEach((k, idx) => console.log(`  ${idx + 1}) ${profiles.apiProviders[k].label}`));
        console.log('  0) 暂不配置 API，仅使用本机已扫到的工具');
        const pAns = (await rl.question('请选择序号 [默认 1]：')).trim();
        const picked = pAns === '0' ? null : keys[Math.max(0, (Number(pAns || 1) || 1) - 1)] || 'siliconflow';
        if (picked) {
          const preset = profiles.apiProviders[picked];
          if (!preset.optionalKey) {
            const keyVal = (await rl.question(`请粘贴 ${preset.envKey}（仅保存在本机 .env，不会写入配置和日志）：`)).trim();
            if (keyVal) saveLocalEnv({ [preset.envKey]: keyVal }, dataDir);
          }
          apiSelections.push({ providerKey: picked, baseUrl: preset.baseUrl, envKey: preset.envKey });
        }
      }
    } finally {
      rl.close();
    }
  }

  const { config, hostRecommendation } = buildAutoCastTeam({
    scanResult,
    apiSelections,
    template,
    hostName,
    userName,
    excludeSelf: typeof flags['exclude-self'] === 'string' ? flags['exclude-self'] : '',
    profilesRegistry: profiles,
  });

  saveConfig(config, dataDir);
  const warning = config.seats.length === 0 ? '未检测到任何本机 Agent 或 API Key，请配置至少 1 个 API Key 或安装支持 ACP 的工具。' : '';
  if (flags.json) {
    console.log(JSON.stringify({ ok: config.seats.length > 0, warning, config, hostRecommendation }, null, 2));
    return;
  }
  printRoster(config, hostRecommendation);
  if (warning) {
    console.log(`\n⚠️ ${warning}`);
  } else {
    console.log(`\n✅ 配置已保存至 ${getDataPaths(dataDir).configPath}`);
    console.log('下一步：运行 `agent-collab board` 打开群聊看板，或在你的 AI 里直接说“让 DeepSeek 也独立出一份方案”。');
  }
}

async function cmdDoctor(flags, dataDir) {
  const cfg = loadConfig(dataDir);
  const paths = getDataPaths(dataDir);
  const reg = await createDriverRegistry({ dataDir });
  const agentRegistry = loadAgentRegistry();
  const scanRes = scanEnvironment({ dataDir, agentRegistry });
  const browser = findLocalBrowser();
  const seats = [];

  for (const s of cfg.seats) {
    const prov = cfg.providers[s.provider];
    const drv = prov ? reg.get(prov.type) : null;
    const h = drv?.health ? await drv.health(prov, { dataDir, probeNetwork: Boolean(flags['probe-network']) }) : { ok: false, error: '驱动未注册' };
    const remediation = h.ok
      ? null
      : buildSeatRemediation(s, prov, h, { agentRegistry, prerequisites: scanRes.prerequisites });
    seats.push({ id: s.id, name: s.name, roleTitle: s.roleTitle, provider: s.provider, type: prov?.type || 'unknown', ...h, remediation });
  }

  const report = {
    nodeVersion: process.version,
    platform: process.platform,
    prerequisites: scanRes.prerequisites,
    dataDir: paths.dataDir,
    configExists: fs.existsSync(paths.configPath),
    browser: browser || null,
    extensionsLoaded: reg.extensionHost.loaded,
    extensionErrors: reg.extensionHost.errors,
    companionHints: scanRes.companionHints,
    seats,
  };

  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log('🩺 Agent Collab 体检报告');
  console.log(`- Node: ${report.prerequisites.node.ok ? '✅' : '❌'} ${report.nodeVersion} (${report.platform}${report.prerequisites.node.ok ? '' : `，需 >= ${report.prerequisites.node.minMajor}`})`);
  console.log(`- npm: ${report.prerequisites.npm.ok ? `✅ ${report.prerequisites.npm.executable}` : '⚠️ 未找到 npm（装本机 CLI 时需要）'}`);
  console.log(`- 数据目录: ${report.dataDir} (${report.configExists ? '已初始化' : '未初始化'})`);
  console.log(`- 长图浏览器: ${report.browser ? `✅ ${report.browser}` : '⚠️ 未找到 Chrome/Edge（不影响群聊，仅影响 PNG 导出）'}`);
  console.log(`- 外部扩展: ${report.extensionsLoaded.length ? report.extensionsLoaded.join(', ') : '无'}`);
  console.log(`\n席位健康检查（${seats.length} 个）：`);
  if (!seats.length) {
    console.log('  （尚未配置席位，请运行 `agent-collab init` 或对 AI 说“帮我初始化 Agent Collab”）');
  }
  for (const s of seats) {
    console.log(`  ${s.ok ? '✅' : '❌'} ${s.name} [${s.id}] (${s.type}) — ${s.ok ? s.version : s.error}`);
    if (!s.ok && s.remediation) {
      console.log(`     🔧 修复建议：${s.remediation.summary}`);
      if (s.remediation.chinaMirrorCommand) {
        console.log(`     🇨🇳 国内加速：${s.remediation.chinaMirrorCommand}`);
      }
      if (s.remediation.login?.cmd) {
        console.log(`     🔑 装后登录：${s.remediation.login.cmd}（${s.remediation.login.note}）`);
      }
      if (s.remediation.nodeTooOld && s.remediation.requiresNodeMajor) {
        console.log(`     ⚠️ 该工具需要 Node.js >= ${s.remediation.requiresNodeMajor}（当前 ${report.nodeVersion}）`);
      }
    }
  }
  if (report.companionHints.length > 0) {
    console.log('\n💡 发现本机已装桌面端但未装配套命令行（可选补装以复用现有额度）：');
    for (const h of report.companionHints) {
      console.log(`  - ${h.agentName} [${h.agentId}]：${h.reason}`);
      if (h.installRecipe?.command) {
        console.log(`    安装命令：${h.installRecipe.command}`);
      }
    }
  }
}

function resolveRunPlan(flags, positionals, dataDir, prompt) {
  const cfg = loadConfig(dataDir);
  const sceneId = typeof flags.scene === 'string' ? flags.scene : 'ask';
  const scene = getScene(sceneId, dataDir);
  if (!scene) {
    const known = loadScenes(dataDir).map((s) => s.id).join(', ');
    throw new Error(`未知场景：${sceneId}（可用场景：${known}）`);
  }

  const targetArg = positionals[0] || cfg.sceneDefaults?.[scene.id] || (scene.id === 'delegate' ? '' : cfg.seats[0]?.id);
  const seat = targetArg ? findSeat(cfg, targetArg) : null;
  if (!seat) {
    throw new Error(
      scene.id === 'delegate'
        ? '当前没有具备写权限的席位可承接 delegate 场景（纯 API 席位仅支持只读任务）。如需外部 AI 直接改文件，请运行 agent-collab scan 查看可补装的本机命令行工具（如 CodeBuddy / DeepSeek Harness / Qwen Code / Codex）。'
        : `未找到可用席位（目标: ${targetArg || '未指定'}）。请先运行 agent-collab init。`
    );
  }
  if (scene.access === 'write' && seat.permission !== 'write') {
    throw new Error(`席位 ${seat.id} 为只读权限，不能执行写任务场景 ${scene.id}。`);
  }

  const cwd = path.resolve(typeof flags.cwd === 'string' ? flags.cwd : process.cwd());
  const convId = typeof flags.conv === 'string' ? flags.conv : (process.env.ANTIGRAVITY_CONVERSATION_ID || '');
  const roomId = deriveRoomId({
    roomId: typeof flags.room === 'string' ? flags.room : '',
    conversationId: convId,
    cwd,
  });

  if (flags['reset-review']) {
    appendRoomEvent(roomId, { kind: 'review_reset', seatId: cfg.host.id, seatName: cfg.host.name }, { dataDir });
  }

  const completedRounds = scene.id === 'review' ? countRecentReviewRounds(roomId, { dataDir }) : 0;
  const explicitRound = flags.round !== undefined ? parseStrictPositiveInt(flags.round, 'round') : null;
  const round = explicitRound !== null ? Math.max(explicitRound, completedRounds + 1) : completedRounds + 1;
  const maxRounds = scene.id === 'review' ? Math.min(cfg.limits.maxReviewRounds, scene.maxRounds || 2) : (scene.maxRounds || 1);
  if (scene.id === 'review' && round > maxRounds) {
    throw new Error(`已触发 ${maxRounds} 轮审查熔断（当前第 ${round} 轮，已完成 ${completedRounds} 轮），请将分歧点直接交由用户拍板，或使用 --reset-review 开启新一轮审查周期。`);
  }

  if (!prompt) throw new Error('缺少任务内容，请通过 --prompt 或 --prompt-file 传入。');

  const blind = flags.blind !== undefined ? Boolean(flags.blind) : Boolean(scene.blind);
  const shareContext = Boolean(flags['share-context']) && !blind;
  return { cfg, scene, seat, cwd, convId, roomId, round, blind, shareContext, prompt };
}

async function executeRunCore(flags, positionals, dataDir, explicitJobId = null) {
  const promptRest = positionals.length > 1 ? positionals.slice(1) : [];
  const prompt = await readTextInput(flags, promptRest, 'prompt', 'prompt-file');
  const { cfg, scene, seat, cwd, convId, roomId, round, blind, shareContext } = resolveRunPlan(flags, positionals, dataDir, prompt);

  const existingRooms = listRooms({ dataDir });
  if (!existingRooms.some((r) => r.roomId === roomId)) {
    appendRoomEvent(
      roomId,
      { kind: 'room_meta', title: typeof flags.title === 'string' ? flags.title : path.basename(cwd), conversationId: convId, cwd },
      { dataDir }
    );
  }

  const sharedCtx = shareContext ? buildSharedContextText(roomId, { dataDir }) : '';
  const systemPrompt = buildSceneSystemPrompt(scene, round);
  const finalPrompt = sharedCtx ? `${sharedCtx}\n\n【当前任务】\n${prompt}` : prompt;
  const permission = scene.access === 'write' ? 'write' : 'read-only';
  const files = splitCsv(flags.files);
  const jobId = explicitJobId || `job_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  const startedAt = new Date().toISOString();

  saveJobState(
    jobId,
    {
      roomId,
      seatId: seat.id,
      seatName: seat.name,
      seatColor: seat.color,
      model: typeof flags.model === 'string' ? flags.model : seat.model,
      sceneId: scene.id,
      status: 'running',
      startedAt,
      lastProgress: '正在启动外部席位…',
    },
    { dataDir }
  );

  const result = await executeSeatWithFallback({
    config: cfg,
    seat,
    allowFallback: !flags['no-fallback'],
    dataDir,
    job: {
      jobId,
      roomId,
      sceneId: scene.id,
      systemPrompt,
      prompt: finalPrompt,
      files,
      cwd,
      permission,
      modelOverride: typeof flags.model === 'string' ? flags.model : '',
      timeoutSec: Number(flags.timeout || cfg.limits.defaultTimeoutSec),
      maxOutputTokens: cfg.limits.maxOutputTokens,
      maxContextBytes: cfg.limits.maxContextBytes,
    },
    emit(ev) {
      if (ev?.type === 'progress' && ev.text) {
        const redacted = redactSecrets(String(ev.text), { dataDir });
        saveJobState(jobId, { lastProgress: redacted.slice(0, 200) }, { dataDir });
      }
    },
  });

  saveJobState(
    jobId,
    {
      status: result.status,
      reply: result.reply || '',
      error: result.error || null,
      durationMs: result.durationMs || 0,
      model: result.model || seat.model,
      executedSeatId: result.executedSeatId || seat.id,
      executedSeatName: result.executedSeatName || seat.name,
      fallbackFrom: result.fallbackFrom || null,
      fallbackReason: result.fallbackReason || null,
      endedAt: new Date().toISOString(),
    },
    { dataDir }
  );

  appendRoomEvent(
    roomId,
    {
      kind: 'ai_reply',
      jobId,
      sceneId: scene.id,
      seatId: result.executedSeatId || seat.id,
      seatName: result.executedSeatName || seat.name,
      seatRole: result.executedSeatRole || seat.roleTitle,
      seatColor: result.executedSeatColor || seat.color,
      seatAvatar: result.executedSeatAvatar || seat.avatar,
      model: result.model || seat.model || '',
      status: result.status,
      blind,
      fallbackFrom: result.fallbackFrom || null,
      fallbackReason: result.fallbackReason || null,
      replyToPreview: `回 ${cfg.host.name}：${redactSecrets(prompt, { dataDir }).slice(0, 80)}`,
      reply: result.reply || '',
      error: result.error || null,
      changedFiles: result.changedFiles || [],
      durationMs: result.durationMs || 0,
      title: typeof flags.title === 'string' ? flags.title : undefined,
    },
    { dataDir }
  );

  return { jobId, roomId, seat, scene, result };
}

async function cmdRun(flags, positionals, dataDir) {
  if (flags.detach) {
    // Pre-validate everything and materialize prompt into a private job file BEFORE detaching
    const promptRest = positionals.length > 1 ? positionals.slice(1) : [];
    const prompt = await readTextInput(flags, promptRest, 'prompt', 'prompt-file');
    const plan = resolveRunPlan(flags, positionals, dataDir, prompt);
    const jobId = `job_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const { jobsDir } = getDataPaths(dataDir);
    ensureDir(jobsDir);
    const promptFile = path.join(jobsDir, `${jobId}.prompt.txt`);
    writeTextAtomic(promptFile, prompt, { mode: 0o600 });

    saveJobState(
      jobId,
      {
        roomId: plan.roomId,
        seatId: plan.seat.id,
        seatName: plan.seat.name,
        seatColor: plan.seat.color,
        sceneId: plan.scene.id,
        status: 'queued',
        startedAt: new Date().toISOString(),
        lastProgress: '已入队，等待后台子进程启动…',
      },
      { dataDir }
    );

    const workerArgs = [
      __filename,
      '_run_worker',
      plan.seat.id,
      '--job-id',
      jobId,
      '--scene',
      plan.scene.id,
      '--room',
      plan.roomId,
      '--cwd',
      plan.cwd,
      '--round',
      String(plan.round),
      '--prompt-file',
      promptFile,
      `--blind=${plan.blind ? 'true' : 'false'}`,
    ];
    if (plan.shareContext) workerArgs.push('--share-context');
    if (flags['no-fallback']) workerArgs.push('--no-fallback');
    if (typeof flags.files === 'string') workerArgs.push('--files', flags.files);
    if (typeof flags.model === 'string') workerArgs.push('--model', flags.model);
    if (typeof flags.title === 'string') workerArgs.push('--title', flags.title);
    if (typeof flags.timeout === 'string') workerArgs.push('--timeout', flags.timeout);
    if (plan.convId) workerArgs.push('--conv', plan.convId);

    const child = spawn(process.execPath, workerArgs, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, ...(dataDir ? { AGENT_COLLAB_DATA_DIR: dataDir } : {}) },
    });
    child.unref();
    const out = { ok: true, detached: true, jobId, roomId: plan.roomId, next: `agent-collab wait ${jobId}` };
    console.log(flags.json ? JSON.stringify(out, null, 2) : `⏳ 已后台启动任务：${jobId}\n获取结果：agent-collab wait ${jobId}`);
    return;
  }

  const { jobId, roomId, scene, result } = await executeRunCore(flags, positionals, dataDir);
  const safeReply = redactSecrets(result.reply || '', { dataDir });
  const safeError = result.error ? redactSecrets(result.error, { dataDir }) : null;
  const safeModel = result.model ? redactSecrets(result.model, { dataDir }) : '';
  const safeFallbackReason = result.fallbackReason ? redactSecrets(result.fallbackReason, { dataDir }) : null;

  if (flags.json) {
    console.log(
      JSON.stringify(
        { jobId, roomId, ...result, model: safeModel, fallbackReason: safeFallbackReason, reply: safeReply, error: safeError },
        null,
        2
      )
    );
    if (result.status !== 'completed') process.exitCode = 1;
    return;
  }

  const icon = result.status === 'completed' ? '✅' : '❌';
  console.log(`### ${icon} ${result.executedSeatName || '席位'} 回执（${scene.name} · ${result.status}）`);
  console.log(`- 房间：\`${roomId}\` | 任务：\`${jobId}\` | 耗时：\`${Math.round((result.durationMs || 0) / 1000)}s\`${result.fallbackFrom ? ` | 已从 ${result.fallbackFrom} 自动降级` : ''}`);
  if (safeError) console.log(`- 错误：${safeError}`);
  console.log('\n---\n');
  console.log(safeReply || safeError || '（无文本输出）');
  if (scene.after) console.log(`\n> 核实提醒：${scene.after}`);
  if (result.status !== 'completed') process.exitCode = 1;
}

async function cmdRunWorker(flags, positionals, dataDir) {
  const jobId = String(flags['job-id'] || '');
  const promptFile = typeof flags['prompt-file'] === 'string' ? flags['prompt-file'] : '';
  try {
    await executeRunCore(flags, positionals, dataDir, jobId);
  } catch (err) {
    if (jobId) {
      saveJobState(
        jobId,
        { status: 'error', error: err?.message || String(err), endedAt: new Date().toISOString() },
        { dataDir }
      );
    }
    process.exitCode = 1;
  } finally {
    if (jobId && promptFile) {
      const { jobsDir } = getDataPaths(dataDir);
      const expectedManagedFile = path.resolve(jobsDir, `${jobId}.prompt.txt`);
      if (path.resolve(promptFile) === expectedManagedFile) {
        try {
          fs.rmSync(expectedManagedFile, { force: true });
        } catch {}
      }
    }
  }
}

async function cmdWait(flags, positionals, dataDir) {
  const jobId = positionals[0] || flags['job-id'];
  if (!jobId) throw new Error('请指定任务号：agent-collab wait <jobId>');
  const deadline = Date.now() + Math.max(5, Number(flags.timeout || 600)) * 1000;

  while (Date.now() < deadline) {
    const st = readJobState(jobId, { dataDir });
    if (st && st.status && st.status !== 'running' && st.status !== 'queued') {
      if (flags.json) {
        console.log(JSON.stringify(st, null, 2));
      } else {
        console.log(`### ${st.status === 'completed' ? '✅' : '❌'} ${st.executedSeatName || st.seatName || jobId}（${st.status}）\n`);
        console.log(st.reply || st.error || '（无输出）');
      }
      if (st.status !== 'completed') process.exitCode = 1;
      return;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`等待任务 ${jobId} 超时`);
}

async function cmdPost(flags, positionals, dataDir) {
  const cfg = loadConfig(dataDir);
  const text = await readTextInput(flags, positionals, 'text', 'text-file');
  if (!text) throw new Error('请通过 --text 或 --text-file 提供内容');
  const kindRaw = String(flags.kind || 'summary');
  const isDecision = kindRaw === 'decision';
  const byUser = isDecision || flags.by === 'user';
  const cwd = path.resolve(typeof flags.cwd === 'string' ? flags.cwd : process.cwd());
  const convId = typeof flags.conv === 'string' ? flags.conv : (process.env.ANTIGRAVITY_CONVERSATION_ID || '');
  const roomId = deriveRoomId({
    roomId: typeof flags.room === 'string' ? flags.room : '',
    conversationId: convId,
    cwd,
  });

  if (!listRooms({ dataDir }).some((r) => r.roomId === roomId)) {
    appendRoomEvent(roomId, { kind: 'room_meta', title: typeof flags.title === 'string' ? flags.title : path.basename(cwd), conversationId: convId, cwd }, { dataDir });
  }

  const ev = appendRoomEvent(
    roomId,
    {
      kind: isDecision ? 'decision' : byUser ? 'user_message' : 'host_post',
      postKind: kindRaw,
      seatId: byUser ? 'user' : cfg.host.id,
      seatName: byUser ? cfg.host.userName : cfg.host.name,
      seatRole: byUser ? '' : '主控',
      seatColor: byUser ? '#64748b' : cfg.host.color,
      seatAvatar: byUser ? 'user' : cfg.host.avatar,
      title: typeof flags.title === 'string' ? flags.title : '',
      text,
    },
    { dataDir }
  );

  console.log(flags.json ? JSON.stringify({ ok: true, roomId, event: ev }, null, 2) : `✅ 已同步至房间 \`${roomId}\`（${kindRaw}）`);
}

async function cmdRead(flags, dataDir) {
  const cfg = loadConfig(dataDir);
  const rooms = listRooms({ dataDir });
  const convId = typeof flags.conv === 'string' ? flags.conv : (process.env.ANTIGRAVITY_CONVERSATION_ID || '');
  let roomId = typeof flags.room === 'string' ? flags.room : '';
  if (!roomId && convId) {
    const d = deriveRoomId({ conversationId: convId });
    if (rooms.some((r) => r.roomId === d)) roomId = d;
  }
  if (!roomId) roomId = rooms[0]?.roomId || '';
  if (!roomId) {
    console.log(flags.json ? JSON.stringify({ rooms: [], detail: null }) : '暂无协作房间记录。');
    return;
  }
  const detail = buildRoomDetail(roomId, cfg, { dataDir });
  const limit = Math.max(1, Number(flags.limit || 10));
  if (flags.json) {
    console.log(JSON.stringify({ ...detail, timeline: detail.timeline.slice(-limit) }, null, 2));
    return;
  }
  console.log(`📋 房间：${detail.title} (${detail.roomId}) | 共 ${detail.timeline.length} 条记录`);
  for (const it of detail.timeline.slice(-limit)) {
    console.log(`\n[${it.seatName || it.seatId}] (${it.kind}) ${String(it.reply || it.text || '').slice(0, 260)}`);
  }
}

async function cmdBoard(flags, dataDir) {
  const info = await startBoardServer({
    forceStandalone: true,
    port: flags.port ? Number(flags.port) : 0,
    dataDir,
  });
  console.log(`💬 Agent Collab 群聊板已启动：${info.url}`);
  console.log('（仅监听 127.0.0.1，已启用一次性令牌头校验 + Host/Origin/CSP 防护；按 Ctrl+C 退出）');
  if (!flags['no-open']) openBrowser(info.url);
}

async function cmdExport(flags, dataDir) {
  const cfg = loadConfig(dataDir);
  const rooms = listRooms({ dataDir });
  const convId = typeof flags.conv === 'string' ? flags.conv : '';
  let roomId = typeof flags.room === 'string' ? flags.room : '';
  if (!roomId && convId) roomId = deriveRoomId({ conversationId: convId });
  if (!roomId) roomId = rooms[0]?.roomId || '';
  if (!roomId) throw new Error('暂无可导出的房间记录。');
  const detail = buildRoomDetail(roomId, cfg, { dataDir });
  const out = await exportRoomPng({
    detail,
    preset: typeof flags.preset === 'string' ? flags.preset : 'promo',
    theme: typeof flags.theme === 'string' ? flags.theme : 'dark',
    filterSeat: typeof flags.seat === 'string' ? flags.seat : 'all',
    outputPath: typeof flags.out === 'string' ? path.resolve(flags.out) : undefined,
    force: Boolean(flags.force),
    dataDir,
  });
  console.log(flags.json ? JSON.stringify(out, null, 2) : `✅ 已导出 2× 群聊长图：${out.filePath} (${out.bytes} bytes)`);
}

function printHelp() {
  console.log(`agent-collab v0.2.1 — 多 AI 群聊协同室（零依赖 · 自动分岗 · 缺件引导 · ACP + 国产 API）

常用命令：
  agent-collab scan                       1 秒扫描本机 Agent（ACP/CLI）与 API Key
  agent-collab init                       智能建群与自动分岗向导（支持 1 个聚合 Key 秒凑 3 AI）
  agent-collab roles                      查看当前团队班底、分岗依据与 6 张场景卡
  agent-collab rules [--append --out F]   生成个性化 AGENTS.md / CLAUDE.md / Cursor 团队协作规则
  agent-collab cast --scene S --seat ID   一句话换岗（如 --scene copy --seat kimi）
  agent-collab doctor                     一键体检（Node / 席位连通性 / 浏览器 / 扩展）
  agent-collab run [席位] --scene plan    派发协作任务（支持 --blind / --detach / --prompt-file）
  agent-collab wait <jobId>               获取 --detach 后台任务结果
  agent-collab post --kind decision       将主控总结或拍板结论同步到群聊板
  agent-collab read                       读取最近群聊记录
  agent-collab board                      启动并打开本地安全群聊网页板
  agent-collab export                     导出 2× Retina 高清群聊长图 PNG`);
}

export async function main(argv = process.argv.slice(2)) {
  const { command, flags, positionals } = parseCliArgs(argv);
  const dataDir = typeof flags['data-dir'] === 'string' ? flags['data-dir'] : undefined;

  if (flags.help || flags.h || command === 'help') {
    printHelp();
    return;
  }

  try {
    switch (command) {
      case 'scan':
        await cmdScan(flags, dataDir);
        break;
      case 'init':
        await cmdInit(flags, dataDir);
        break;
      case 'roles':
      case 'scenes': {
        const cfg = loadConfig(dataDir);
        const scenes = loadScenes(dataDir);
        if (flags.json) {
          console.log(JSON.stringify({ config: cfg, scenes }, null, 2));
        } else {
          printRoster(cfg);
          console.log('\n🎬 可用场景卡：');
          for (const sc of scenes) {
            console.log(`  ${sc.no}. ${sc.name} [${sc.id}] — ${sc.when}`);
          }
        }
        break;
      }
      case 'rules': {
        const cfg = loadConfig(dataDir);
        const format = typeof flags.format === 'string' ? flags.format.toLowerCase() : 'agents';
        const snippet = generateTeamRules(cfg, { format });
        if (typeof flags.out === 'string') {
          const outPath = path.resolve(flags.out);
          if (flags.append) {
            const res = upsertRulesIntoFile(outPath, snippet);
            console.log(
              flags.json
                ? JSON.stringify({ ok: true, ...res }, null, 2)
                : `✅ 已${res.updatedExistingBlock ? '更新' : '追加'} Agent Collab 团队规则至：${outPath}`
            );
          } else {
            if (fs.existsSync(outPath) && !flags.force) {
              throw new Error(`目标文件已存在（${outPath}）；若要安全合并请加 --append，若要覆盖请加 --force。`);
            }
            writeTextAtomic(outPath, snippet);
            console.log(flags.json ? JSON.stringify({ ok: true, filePath: outPath }, null, 2) : `✅ 已写入团队规则：${outPath}`);
          }
        } else {
          console.log(flags.json ? JSON.stringify({ ok: true, format, snippet }, null, 2) : snippet);
        }
        break;
      }
      case 'cast': {
        const sceneId = String(flags.scene || positionals[0] || '');
        const seatId = String(flags.seat || positionals[1] || '');
        if (!sceneId || !seatId) throw new Error('用法：agent-collab cast --scene <场景> --seat <席位>');
        const next = assignSceneSeat(loadConfig(dataDir), sceneId, seatId);
        saveConfig(next, dataDir);
        console.log(flags.json ? JSON.stringify({ ok: true, sceneDefaults: next.sceneDefaults }) : `✅ 已将场景 \`${sceneId}\` 默认席位调整为 \`${seatId}\``);
        break;
      }
      case 'doctor':
        await cmdDoctor(flags, dataDir);
        break;
      case 'run':
        await cmdRun(flags, positionals, dataDir);
        break;
      case '_run_worker':
        await cmdRunWorker(flags, positionals, dataDir);
        break;
      case 'wait':
        await cmdWait(flags, positionals, dataDir);
        break;
      case 'post':
        await cmdPost(flags, positionals, dataDir);
        break;
      case 'read':
        await cmdRead(flags, dataDir);
        break;
      case 'board':
        await cmdBoard(flags, dataDir);
        break;
      case 'export':
        await cmdExport(flags, dataDir);
        break;
      default:
        console.error(`未知命令：${command}`);
        printHelp();
        process.exitCode = 1;
    }
  } catch (err) {
    console.error(`❌ ${redactSecrets(err?.message || String(err), { dataDir })}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  main();
}
