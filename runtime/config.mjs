import fs from 'node:fs';
import { getDataPaths, readEnvSecret, writeJsonAtomic } from './paths.mjs';

export const DEFAULT_LIMITS = Object.freeze({
  maxReviewRounds: 2,
  defaultTimeoutSec: 600,
  maxOutputTokens: 4096,
  maxContextBytes: 64 * 1024,
});

export function clampMaxReviewRounds(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 2;
  return Math.min(3, Math.max(1, Math.trunc(n)));
}

export function normalizeConfig(raw = {}) {
  const hostRaw = raw.host || {};
  const limitsRaw = raw.limits || {};
  const providers = {};
  for (const [id, p] of Object.entries(raw.providers || {})) {
    if (!id || !p || typeof p !== 'object') continue;
    providers[id] = {
      type: String(p.type || 'openai-compat'),
      baseUrl: p.baseUrl ? String(p.baseUrl) : undefined,
      apiKey: p.apiKey ? String(p.apiKey) : undefined,
      optionalKey: Boolean(p.optionalKey),
      command: p.command ? String(p.command) : undefined,
      args: Array.isArray(p.args) ? p.args.map(String) : undefined,
      cliKind: p.cliKind ? String(p.cliKind) : undefined,
      effort: p.effort ? String(p.effort) : undefined,
      proxyUrl: p.proxyUrl ? String(p.proxyUrl) : undefined,
      agentId: p.agentId ? String(p.agentId) : undefined,
      headers: p.headers && typeof p.headers === 'object' ? { ...p.headers } : undefined,
    };
  }

  const seats = Array.isArray(raw.seats)
    ? raw.seats
        .filter((s) => s && typeof s === 'object' && s.id)
        .map((s) => ({
          id: String(s.id).trim(),
          name: String(s.name || s.id).trim(),
          roleTitle: String(s.roleTitle || '').trim(),
          reason: String(s.reason || '').trim(),
          avatar: String(s.avatar || 'bot').trim(),
          color: String(s.color || '#60a5fa').trim(),
          provider: String(s.provider || '').trim(),
          model: s.model ? String(s.model).trim() : '',
          profile: String(s.profile || 'general').trim(),
          scenes: Array.isArray(s.scenes) ? s.scenes.map(String) : ['plan', 'advise', 'review', 'ask'],
          permission: s.permission === 'write' ? 'write' : 'read-only',
          fallback: Array.isArray(s.fallback) ? s.fallback.map(String) : [],
          enabled: s.enabled !== false,
        }))
    : [];

  const sceneDefaults = {};
  for (const [sceneId, seatId] of Object.entries(raw.sceneDefaults || {})) {
    if (sceneId && seatId) sceneDefaults[String(sceneId)] = String(seatId);
  }

  return {
    version: 1,
    template: ['code', 'content', 'research'].includes(raw.template) ? raw.template : 'code',
    host: {
      id: String(hostRaw.id || 'host'),
      name: String(hostRaw.name || '主控助手'),
      userName: String(hostRaw.userName || '我'),
      avatar: String(hostRaw.avatar || 'spark'),
      color: String(hostRaw.color || '#8ab4f0'),
    },
    providers,
    seats,
    sceneDefaults,
    singleModelNotice: raw.singleModelNotice ? String(raw.singleModelNotice) : '',
    limits: {
      maxReviewRounds: clampMaxReviewRounds(limitsRaw.maxReviewRounds ?? DEFAULT_LIMITS.maxReviewRounds),
      defaultTimeoutSec: Math.max(30, Number(limitsRaw.defaultTimeoutSec || DEFAULT_LIMITS.defaultTimeoutSec)),
      maxOutputTokens: Math.max(256, Number(limitsRaw.maxOutputTokens || DEFAULT_LIMITS.maxOutputTokens)),
      maxContextBytes: Math.max(4096, Number(limitsRaw.maxContextBytes || DEFAULT_LIMITS.maxContextBytes)),
    },
  };
}

export function loadConfig(overrideDir) {
  const { configPath } = getDataPaths(overrideDir);
  if (!fs.existsSync(configPath)) return normalizeConfig({});
  try {
    return normalizeConfig(JSON.parse(fs.readFileSync(configPath, 'utf8')));
  } catch {
    return normalizeConfig({});
  }
}

export function saveConfig(cfg, overrideDir) {
  const { configPath } = getDataPaths(overrideDir);
  const normalized = normalizeConfig(cfg);
  writeJsonAtomic(configPath, normalized);
  return normalized;
}

export function resolveProviderApiKey(providerCfg = {}, overrideDir) {
  const spec = String(providerCfg.apiKey || '').trim();
  if (!spec) return '';
  if (spec.startsWith('env:')) {
    return readEnvSecret(spec.slice(4).trim(), overrideDir);
  }
  return spec;
}

export function findSeat(cfg, seatOrScene) {
  const seats = (cfg?.seats || []).filter((s) => s.enabled !== false);
  const raw = String(seatOrScene || '').trim();
  if (!raw) return seats[0] || null;
  const lower = raw.toLowerCase();

  // 1. Exact case-sensitive ID match first
  const exactId = seats.find((s) => s.id === raw);
  if (exactId) return exactId;

  // 2. Case-insensitive ID match (reject if ambiguous)
  const ciIds = seats.filter((s) => s.id.toLowerCase() === lower);
  if (ciIds.length === 1) return ciIds[0];
  if (ciIds.length > 1) {
    throw new Error(`存在多个仅大小写不同的席位 ID（${ciIds.map((s) => s.id).join(', ')}），请按精确大小写指定。`);
  }

  // 3. Display name match (reject if ambiguous)
  const byName = seats.filter((s) => s.name === raw || s.name.toLowerCase() === lower);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    throw new Error(`存在多个同名席位「${raw}」（${byName.map((s) => s.id).join(', ')}），请使用精确席位 ID。`);
  }

  // 4. Scene default mapping
  const mapped = cfg?.sceneDefaults?.[lower];
  if (mapped) {
    const byMapped = seats.find((s) => s.id === mapped);
    if (byMapped) return byMapped;
  }

  return seats.find((s) => s.scenes.includes(lower)) || null;
}
