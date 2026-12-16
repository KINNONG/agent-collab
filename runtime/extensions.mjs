import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getDataPaths } from './paths.mjs';

const BUILTIN_DRIVER_TYPES = new Set(['openai-compat', 'acp', 'cli-native']);

export function createExtensionHost() {
  const drivers = new Map();
  const onJobCompleteHooks = [];
  const loaded = [];
  const errors = [];

  return {
    drivers,
    onJobCompleteHooks,
    loaded,
    errors,
    async emitJobComplete(payload) {
      for (const hook of onJobCompleteHooks) {
        try {
          await hook(payload);
        } catch (err) {
          errors.push({ phase: 'onJobComplete', error: err?.message || String(err) });
        }
      }
    },
  };
}

export async function loadExternalExtensions(overrideDir) {
  const host = createExtensionHost();
  const { extensionsDir } = getDataPaths(overrideDir);
  if (!fs.existsSync(extensionsDir)) return host;

  let entries = [];
  try {
    entries = fs.readdirSync(extensionsDir, { withFileTypes: true });
  } catch {
    return host;
  }

  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const entryFile = path.join(extensionsDir, ent.name, 'index.mjs');
    if (!fs.existsSync(entryFile)) continue;

    // Transactional staging: only commit drivers & hooks if register() succeeds cleanly
    const stagedDrivers = new Map();
    const stagedHooks = [];
    const stagedApi = {
      registerDriver(type, driver) {
        const key = String(type || '').trim();
        if (!key || !driver || typeof driver.run !== 'function') {
          throw new Error(`无效驱动注册：${key}`);
        }
        if (BUILTIN_DRIVER_TYPES.has(key)) {
          throw new Error(`扩展 ${ent.name} 禁止覆盖内置驱动：${key}`);
        }
        if (host.drivers.has(key) || stagedDrivers.has(key)) {
          throw new Error(`驱动类型重复注册：${key}`);
        }
        stagedDrivers.set(key, driver);
      },
      onJobComplete(fn) {
        if (typeof fn === 'function') stagedHooks.push(fn);
      },
    };

    try {
      const mod = await import(pathToFileURL(entryFile).href);
      const register = mod.default || mod.register;
      if (typeof register === 'function') {
        await register(stagedApi);
        for (const [k, drv] of stagedDrivers.entries()) host.drivers.set(k, drv);
        for (const h of stagedHooks) host.onJobCompleteHooks.push(h);
        host.loaded.push(ent.name);
      }
    } catch (err) {
      host.errors.push({ extension: ent.name, error: err?.message || String(err) });
    }
  }
  return host;
}
