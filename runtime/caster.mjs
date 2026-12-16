import { normalizeConfig } from './config.mjs';
import { loadProfilesRegistry } from './scanner.mjs';

const SCENE_IDS = ['plan', 'advise', 'delegate', 'review', 'copy', 'ask'];

function scoreSeatForScene(seat, sceneId, modelProfiles) {
  const prof = modelProfiles[seat.profile] || modelProfiles.general;
  return Number(prof?.scores?.[sceneId] ?? 75);
}

function uniqueSeatId(baseId, providerKey, usedSeatIds) {
  if (!usedSeatIds.has(baseId)) return baseId;
  const scoped = `${baseId}-${providerKey || 'api'}`;
  if (!usedSeatIds.has(scoped)) return scoped;
  let n = 2;
  while (usedSeatIds.has(`${scoped}-${n}`)) n += 1;
  return `${scoped}-${n}`;
}

export function recommendHostNote(detectedAgents = []) {
  if (detectedAgents.length <= 1) {
    return '当前正在跟你对话的 AI 助手即为默认主控（总导演），无需切换原有软件。';
  }
  const preferredOrder = ['antigravity', 'claude', 'dsh', 'codebuddy', 'codex', 'kimi'];
  const best = preferredOrder.find((id) => detectedAgents.some((a) => a.id === id));
  const bestObj = detectedAgents.find((a) => a.id === best);
  return bestObj
    ? `你在哪个 AI 软件里使用本技能，它就自动作为当前主控；若本机多工具并存，优先推荐用 ${bestObj.name} 作为日常总导演（上下文和工具调度更稳）。`
    : '你在哪个 AI 软件里使用本技能，它就自动作为当前主控。';
}

export function buildAutoCastTeam({
  scanResult,
  apiSelections = [],
  template = 'code',
  hostId = 'host',
  hostName = '主控助手',
  userName = '我',
  excludeSelf = '',
  profilesRegistry,
} = {}) {
  const profiles = profilesRegistry || loadProfilesRegistry();
  const modelProfiles = profiles.modelProfiles || {};
  const tpl = profiles.templates?.[template] || profiles.templates?.code || { roleTitles: {} };

  const providers = {};
  const seats = [];
  const usedSeatIds = new Set();
  const addSeat = (seat) => {
    if (!seat || usedSeatIds.has(seat.id)) return;
    usedSeatIds.add(seat.id);
    seats.push(seat);
  };

  // 1. Add detected local ACP / native CLI agents
  const selfKey = String(excludeSelf || '').trim().toLowerCase();
  for (const agent of scanResult?.detectedAgents || []) {
    if (selfKey && agent.id.toLowerCase() === selfKey) continue;
    const providerId = `local-${agent.id}`;
    providers[providerId] = {
      type: agent.driver === 'acp' ? 'acp' : 'cli-native',
      command: agent.executable || agent.find?.[0] || agent.id,
      args: agent.args || [],
      cliKind: agent.cliKind || undefined,
      agentId: agent.id,
    };
    const prof = modelProfiles[agent.profile] || modelProfiles.general;
    addSeat({
      id: uniqueSeatId(agent.id, 'local', usedSeatIds),
      name: agent.short || agent.name,
      roleTitle: '',
      reason: prof.reason || '',
      avatar: agent.avatar || 'bot',
      color: agent.color || '#60a5fa',
      provider: providerId,
      model: '',
      profile: agent.profile || 'general',
      scenes: agent.supportsWrite ? [...SCENE_IDS] : ['plan', 'advise', 'review', 'copy', 'ask'],
      permission: agent.supportsWrite ? 'write' : 'read-only',
      fallback: [],
      enabled: true,
    });
  }

  // 2. Add explicitly selected or env-detected API providers
  const apiList = apiSelections.length
    ? apiSelections
    : (scanResult?.detectedApiProviders || []).map((p) => ({
        providerKey: p.id,
        baseUrl: p.baseUrl,
        envKey: p.envKey,
      }));

  let singleModelNotice = '';
  for (const sel of apiList) {
    const provKey = sel.providerKey || 'custom';
    const preset = profiles.apiProviders?.[provKey];
    const providerId = `api-${provKey}`;
    const baseUrl = sel.baseUrl || preset?.baseUrl || '';
    const envKey = sel.envKey || preset?.envKey || 'OPENAI_API_KEY';
    if (!baseUrl) continue;

    providers[providerId] = {
      type: 'openai-compat',
      baseUrl,
      apiKey: `env:${envKey}`,
      optionalKey: Boolean(preset?.optionalKey),
    };

    if (preset?.multiModel && Array.isArray(preset.defaultTeam) && !sel.model) {
      for (const member of preset.defaultTeam) {
        const prof = modelProfiles[member.profile] || modelProfiles.general;
        addSeat({
          id: uniqueSeatId(member.id, provKey, usedSeatIds),
          name: member.name,
          roleTitle: '',
          reason: prof.reason || '',
          avatar: member.avatar || 'owl',
          color: member.color || '#60a5fa',
          provider: providerId,
          model: member.model,
          profile: member.profile || 'general',
          scenes: ['plan', 'advise', 'review', 'copy', 'ask'],
          permission: 'read-only',
          fallback: [],
          enabled: true,
        });
      }
    } else {
      const modelName = sel.model || preset?.defaultModel || 'deepseek-chat';
      const profileKey = sel.profile || preset?.profile || 'general';
      const prof = modelProfiles[profileKey] || modelProfiles.general;
      const baseId = sel.seatId || provKey;
      const baseName = sel.name || preset?.label?.split(/[（(]/)[0]?.trim() || baseId;
      addSeat({
        id: uniqueSeatId(baseId, provKey, usedSeatIds),
        name: baseName,
        roleTitle: '',
        reason: prof.reason || '',
        avatar: preset?.avatar || 'owl',
        color: preset?.color || '#5b8def',
        provider: providerId,
        model: modelName,
        profile: profileKey,
        scenes: ['plan', 'advise', 'review', 'copy', 'ask'],
        permission: 'read-only',
        fallback: [],
        enabled: true,
      });
    }
  }

  // 3. Single-model bootstrap fallback: 1 API key -> 3 role-specialized seats + transparent notice
  if (seats.length === 1 && providers[seats[0].provider]?.type === 'openai-compat') {
    const base = seats[0];
    const preset = profiles.apiProviders?.[base.provider.replace(/^api-/, '')];
    const altModel = preset?.chatModel || base.model;
    seats.length = 0;
    usedSeatIds.clear();
    const roleSpecs = [
      { id: 'planner', name: tpl.roleTitles?.plan || '方案官', avatar: 'owl', color: '#5b8def', model: base.model, reason: '负责独立双盲出方案与结构拆解' },
      { id: 'reviewer', name: tpl.roleTitles?.review || '审查官', avatar: 'fox', color: '#e8a07a', model: base.model, reason: '负责按高/中/低分级找硬伤与漏洞' },
      { id: 'advisor', name: tpl.roleTitles?.advise || '顾问', avatar: 'cat', color: '#38bdf8', model: altModel, reason: '负责反向挑刺、资料核对与表达把关' },
    ];
    for (const r of roleSpecs) {
      addSeat({
        ...base,
        id: r.id,
        name: r.name,
        roleTitle: r.name,
        reason: r.reason,
        avatar: r.avatar,
        color: r.color,
        model: r.model,
        scenes: ['plan', 'advise', 'review', 'copy', 'ask'],
      });
    }
    singleModelNotice = `当前 3 个席位共用 ${base.name}（${base.model}），已按不同岗位拆开；再加 1 个 Kimi / Qwen 或聚合 Key 即可解锁真正跨模型异构碰撞。`;
  }

  // 4. Auto-assign sceneDefaults (STRICT: delegate only goes to write-capable seats!)
  const sceneDefaults = {};
  const assignedCount = new Map(seats.map((s) => [s.id, 0]));

  for (const sceneId of SCENE_IDS) {
    const eligible = sceneId === 'delegate'
      ? seats.filter((s) => s.permission === 'write')
      : seats;
    if (!eligible.length) continue;
    const ranked = [...eligible].sort((a, b) => {
      const sa = scoreSeatForScene(a, sceneId, modelProfiles) - (assignedCount.get(a.id) || 0) * 6;
      const sb = scoreSeatForScene(b, sceneId, modelProfiles) - (assignedCount.get(b.id) || 0) * 6;
      return sb - sa;
    });
    const winner = ranked[0];
    sceneDefaults[sceneId] = winner.id;
    assignedCount.set(winner.id, (assignedCount.get(winner.id) || 0) + 1);
  }

  // 5. Assign readable roleTitle & same-trust-boundary fallback chain (never auto-leak local tasks to cloud APIs)
  for (const seat of seats) {
    const ownedScenes = SCENE_IDS.filter((sc) => sceneDefaults[sc] === seat.id);
    if (!seat.roleTitle) {
      const titles = ownedScenes
        .map((sc) => tpl.roleTitles?.[sc])
        .filter(Boolean)
        .filter((v, i, arr) => arr.indexOf(v) === i);
      seat.roleTitle = titles.length ? titles.slice(0, 2).join(' / ') : (tpl.roleTitles?.ask || '协作席位');
    }
    const myType = providers[seat.provider]?.type;
    const isLocal = myType === 'acp' || myType === 'cli-native';
    seat.fallback = seats
      .filter((other) => {
        if (other.id === seat.id) return false;
        const otherType = providers[other.provider]?.type;
        if (isLocal) {
          // Local agents only auto-fallback to other local agents
          return otherType === 'acp' || otherType === 'cli-native';
        }
        // API seats only auto-fallback within the same provider by default
        return other.provider === seat.provider;
      })
      .slice(0, 2)
      .map((o) => o.id);
  }

  const config = normalizeConfig({
    version: 1,
    template,
    host: { id: hostId, name: hostName, userName },
    providers,
    seats,
    sceneDefaults,
    singleModelNotice,
  });

  return {
    config,
    hostRecommendation: recommendHostNote(scanResult?.detectedAgents || []),
  };
}

export function assignSceneSeat(cfg, sceneId, seatId) {
  const next = normalizeConfig(cfg);
  const key = String(seatId || '').trim();
  const lower = key.toLowerCase();

  let target = next.seats.find((s) => s.id === key);
  if (!target) {
    const ciIds = next.seats.filter((s) => s.id.toLowerCase() === lower);
    if (ciIds.length > 1) {
      throw new Error(`存在多个仅大小写不同的席位 ID（${ciIds.map((s) => s.id).join(', ')}），请按精确大小写指定。`);
    }
    target = ciIds[0] || null;
  }
  if (!target) {
    const byName = next.seats.filter((s) => s.name === key || s.name.toLowerCase() === lower);
    if (byName.length > 1) {
      throw new Error(`存在多个同名席位「${key}」：${byName.map((s) => s.id).join(', ')}，请使用精确席位 ID 指定。`);
    }
    target = byName[0] || null;
  }
  if (!target) {
    throw new Error(`未找到席位：${seatId}（现有席位：${next.seats.map((s) => s.id).join(', ') || '无'}）`);
  }
  if (sceneId === 'delegate' && target.permission !== 'write') {
    throw new Error(`席位 ${target.id} 当前为只读权限，不能分配给写代码场景 delegate。`);
  }
  next.sceneDefaults[String(sceneId)] = target.id;
  return next;
}
