import fs from 'node:fs';
import path from 'node:path';
import { REGISTRY_DIR, expandHome, loadLocalEnv } from './paths.mjs';

export function loadAgentRegistry() {
  const p = path.join(REGISTRY_DIR, 'agents.json');
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

export function loadProfilesRegistry() {
  const p = path.join(REGISTRY_DIR, 'profiles.json');
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function isExecutableFile(p) {
  try {
    const st = fs.statSync(p);
    return st.isFile();
  } catch {
    return false;
  }
}

export function resolveExecutableOnPath(cmdName, envPath = process.env.PATH || '') {
  if (!cmdName) return null;
  const dirs = String(envPath).split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];

  const hasExt = Boolean(path.extname(cmdName));
  for (const dir of dirs) {
    if (hasExt) {
      const direct = path.join(dir, cmdName);
      if (isExecutableFile(direct)) return direct;
    } else {
      for (const ext of exts) {
        const candidate = path.join(dir, `${cmdName}${ext}`);
        if (isExecutableFile(candidate)) return candidate;
        if (process.platform === 'win32') {
          const lower = path.join(dir, `${cmdName}${ext.toLowerCase()}`);
          if (isExecutableFile(lower)) return lower;
        }
      }
    }
  }
  return null;
}

export function detectAgentExecutable(agentDef, options = {}) {
  const envPath = options.envPath ?? process.env.PATH ?? '';
  for (const name of agentDef.find || []) {
    const found = resolveExecutableOnPath(name, envPath);
    if (found) return found;
  }
  for (const rawPath of agentDef.paths || []) {
    const abs = path.resolve(expandHome(rawPath));
    if (isExecutableFile(abs)) return abs;
  }
  return null;
}

export function scanEnvironment(options = {}) {
  const registry = options.agentRegistry || loadAgentRegistry();
  const profiles = options.profilesRegistry || loadProfilesRegistry();
  const localEnv = options.localEnv || loadLocalEnv(options.dataDir);
  const procEnv = options.procEnv || process.env;

  const detectedAgents = [];
  const missingAgents = [];

  for (const def of registry.agents || []) {
    const executable = options.disableFsProbe ? null : detectAgentExecutable(def, options);
    if (executable) {
      detectedAgents.push({ ...def, executable, available: true });
    } else {
      missingAgents.push({ ...def, executable: null, available: false });
    }
  }

  const detectedApiProviders = [];
  for (const [id, spec] of Object.entries(profiles.apiProviders || {})) {
    const keyVal = String(localEnv[spec.envKey] || procEnv[spec.envKey] || '').trim();
    if (keyVal) {
      detectedApiProviders.push({
        id,
        ...spec,
        hasKey: true,
        source: localEnv[spec.envKey] ? 'local-.env' : 'process.env',
      });
    }
  }

  return {
    platform: process.platform,
    nodeVersion: process.version,
    detectedAgents,
    missingAgents,
    detectedApiProviders,
  };
}
