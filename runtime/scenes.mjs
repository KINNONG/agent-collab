import fs from 'node:fs';
import path from 'node:path';
import { BUILTIN_SCENES_DIR, getDataPaths } from './paths.mjs';

function parseScalar(raw) {
  const v = String(raw ?? '').trim();
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^-?\d+$/.test(v)) return Number(v);
  if (v.startsWith('[') && v.endsWith(']')) {
    return v
      .slice(1, -1)
      .split(',')
      .map((s) => s.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean);
  }
  return v.replace(/^["']|["']$/g, '');
}

export function parseSceneMarkdown(rawText, filePath = '') {
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  let meta = {};
  let body = text.trim();

  if (text.startsWith('---\n')) {
    const endIdx = text.indexOf('\n---\n', 4);
    if (endIdx !== -1) {
      const fm = text.slice(4, endIdx);
      body = text.slice(endIdx + 5).trim();
      for (const line of fm.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const colon = trimmed.indexOf(':');
        if (colon <= 0) continue;
        const k = trimmed.slice(0, colon).trim();
        const v = trimmed.slice(colon + 1).trim();
        meta[k] = parseScalar(v);
      }
    }
  }

  const baseId = path.basename(filePath, '.md').replace(/^\d+-/, '');
  const id = String(meta.id || baseId || 'custom').trim();
  const roundSplit = body.split(/\n===\s*再来一轮\s*===\n/);
  const promptRound1 = (roundSplit[0] || '').trim();
  const promptRound2 = (roundSplit[1] || '').trim();

  return {
    id,
    no: Number(meta.no || 99),
    name: String(meta.name || id),
    say: String(meta.say || ''),
    when: String(meta.when || ''),
    access: meta.access === 'write' ? 'write' : 'read',
    blind: Boolean(meta.blind),
    maxRounds: Math.max(1, Number(meta.max_rounds || 1)),
    prefer: Array.isArray(meta.prefer)
      ? meta.prefer.map(String)
      : typeof meta.prefer === 'string' && meta.prefer
        ? meta.prefer.split(/[\s,]+/).filter(Boolean)
        : [],
    after: String(meta.after || ''),
    promptRound1,
    promptRound2,
    sourcePath: filePath,
  };
}

function readScenesFromDir(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  const files = fs
    .readdirSync(dirPath)
    .filter((f) => f.endsWith('.md'))
    .sort();
  const out = [];
  for (const f of files) {
    const abs = path.join(dirPath, f);
    try {
      out.push(parseSceneMarkdown(fs.readFileSync(abs, 'utf8'), abs));
    } catch {}
  }
  return out;
}

export function loadScenes(overrideDir) {
  const { userScenesDir } = getDataPaths(overrideDir);
  const byId = new Map();
  for (const sc of readScenesFromDir(BUILTIN_SCENES_DIR)) {
    byId.set(sc.id, { ...sc, isUserCustom: false });
  }
  for (const sc of readScenesFromDir(userScenesDir)) {
    byId.set(sc.id, { ...sc, isUserCustom: true });
  }
  return [...byId.values()].sort((a, b) => a.no - b.no || a.id.localeCompare(b.id));
}

export function getScene(sceneId, overrideDir) {
  const list = loadScenes(overrideDir);
  const key = String(sceneId || '').trim().toLowerCase();
  return list.find((s) => s.id.toLowerCase() === key || s.name === sceneId) || null;
}

export function buildSceneSystemPrompt(scene, round = 1) {
  if (!scene) return '';
  if (round > 1 && scene.promptRound2) {
    return `${scene.promptRound1}\n\n【第 ${round} 轮复核补充要求】\n${scene.promptRound2}`;
  }
  return scene.promptRound1;
}
