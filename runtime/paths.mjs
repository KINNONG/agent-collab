import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, '..');
export const REGISTRY_DIR = path.join(REPO_ROOT, 'registry');
export const BUILTIN_SCENES_DIR = path.join(REGISTRY_DIR, 'scenes');

export function resolveDataDir(overrideDir) {
  const raw = overrideDir || process.env.AGENT_COLLAB_DATA_DIR || path.join(os.homedir(), '.agent-collab');
  return path.resolve(expandHome(raw));
}

export function expandHome(filePath) {
  const s = String(filePath || '');
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

export function getDataPaths(overrideDir) {
  const dataDir = resolveDataDir(overrideDir);
  return {
    dataDir,
    configPath: path.join(dataDir, 'collab.config.json'),
    envPath: path.join(dataDir, '.env'),
    roomsDir: path.join(dataDir, 'rooms'),
    jobsDir: path.join(dataDir, 'jobs'),
    exportsDir: path.join(dataDir, 'exports'),
    userScenesDir: path.join(dataDir, 'scenes'),
    extensionsDir: process.env.AGENT_COLLAB_EXTENSIONS_DIR
      ? path.resolve(expandHome(process.env.AGENT_COLLAB_EXTENSIONS_DIR))
      : path.join(dataDir, 'extensions'),
  };
}

export function writeTextAtomic(filePath, text, options = {}) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  const writeOpts = { encoding: 'utf8', ...(options.mode ? { mode: options.mode } : {}) };
  fs.writeFileSync(tmp, text, writeOpts);
  if (options.mode && process.platform !== 'win32') {
    try {
      fs.chmodSync(tmp, options.mode);
    } catch {}
  }
  fs.renameSync(tmp, filePath);
}

export function writeJsonAtomic(filePath, obj, options = {}) {
  writeTextAtomic(filePath, `${JSON.stringify(obj, null, 2)}\n`, options);
}

export function parseEnvFile(text) {
  const out = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"')) {
      try {
        val = JSON.parse(val);
      } catch {
        val = val.slice(1, -1);
      }
    } else if (val.startsWith("'") && val.endsWith("'")) {
      val = val.slice(1, -1);
    }
    if (key) out[key] = String(val);
  }
  return out;
}

export function loadLocalEnv(overrideDir) {
  const { envPath } = getDataPaths(overrideDir);
  if (!fs.existsSync(envPath)) return {};
  try {
    return parseEnvFile(fs.readFileSync(envPath, 'utf8'));
  } catch {
    return {};
  }
}

export function saveLocalEnv(entries = {}, overrideDir) {
  const { envPath } = getDataPaths(overrideDir);
  const current = loadLocalEnv(overrideDir);
  const merged = { ...current };
  for (const [k, v] of Object.entries(entries)) {
    if (!k) continue;
    if (v === null || v === undefined || v === '') continue;
    merged[String(k).trim()] = String(v).trim();
  }
  const lines = [
    '# Agent Collab local secrets (never commit this file)',
    ...Object.entries(merged).map(([k, v]) => `${k}=${JSON.stringify(v)}`),
  ];
  writeTextAtomic(envPath, `${lines.join('\n')}\n`, { mode: 0o600 });
  return merged;
}

export function readEnvSecret(envKey, overrideDir) {
  if (!envKey) return '';
  const local = loadLocalEnv(overrideDir);
  return String(local[envKey] || process.env[envKey] || '').trim();
}

const GENERIC_SECRET_PATTERNS = [
  /\b(sk-(?:proj-|ant-api\d+-|or-v\d+-)?[A-Za-z0-9_-]{16,})\b/g,
  /\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g,
  /\b(github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\b(AIza[0-9A-Za-z_-]{30,})\b/g,
  /\b(xai-[A-Za-z0-9_-]{20,})\b/g,
  /(Bearer\s+)[A-Za-z0-9._-]{16,}/gi,
  /((?:api[_-]?key|secret|token|authorization)\s*[:=]\s*["']?)[A-Za-z0-9._-]{16,}/gi,
];

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function redactSecrets(input, options = {}) {
  let out = String(input ?? '');
  if (!out) return out;
  const known = new Set();
  for (const s of options.extraSecrets || []) {
    if (typeof s === 'string' && s.trim().length >= 8) known.add(s.trim());
  }
  if (options.includeLocalEnv !== false) {
    const local = loadLocalEnv(options.dataDir);
    for (const v of Object.values(local)) {
      if (typeof v === 'string' && v.trim().length >= 8) known.add(v.trim());
    }
  }
  for (const secret of known) {
    out = out.replace(new RegExp(escapeRegExp(secret), 'g'), '[REDACTED_SECRET]');
  }
  for (const re of GENERIC_SECRET_PATTERNS) {
    out = out.replace(re, (match, p1) => {
      if (p1 && /^(?:Bearer\s+|(?:api[_-]?key|secret|token|authorization))/i.test(p1)) {
        return `${p1}[REDACTED]`;
      }
      return '[REDACTED]';
    });
  }
  return out;
}

export function assertPathInsideDir(targetPath, baseDir) {
  const baseAbs = path.resolve(baseDir);
  const targetAbs = path.resolve(targetPath);
  const rel = path.relative(baseAbs, targetAbs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`路径越界：${targetPath} 不在允许目录内`);
  }
  // Also reject symlinks/junctions escaping baseDir
  if (fs.existsSync(baseAbs)) {
    const baseReal = fs.realpathSync(baseAbs);
    let probe = targetAbs;
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    if (fs.existsSync(probe)) {
      const probeReal = fs.realpathSync(probe);
      const realRel = path.relative(baseReal, probeReal);
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
        throw new Error(`符号链接路径越界：${targetPath}`);
      }
    }
  }
  return targetAbs;
}
