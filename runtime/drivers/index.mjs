import { loadExternalExtensions } from '../extensions.mjs';
import { acpDriver } from './acp.mjs';
import { cliNativeDriver } from './cli-native.mjs';
import { openaiCompatDriver } from './openai-compat.mjs';

export function isFallbackableError(res) {
  if (!res || res.status === 'completed') return false;
  if (res.status === 'timeout') return true;
  if ([402, 429, 500, 502, 503, 504].includes(Number(res.httpStatus))) return true;
  const msg = String(res.error || '').toLowerCase();
  return /timeout|offline|rate.?limit|quota|402|429|503|econnrefused|enotfound|未找到命令|无法启动|acp 进程提前退出|acp 通信失败/.test(msg);
}

export async function createDriverRegistry(options = {}) {
  const extHost = options.extensionHost || (await loadExternalExtensions(options.dataDir));
  const map = new Map([
    ['openai-compat', openaiCompatDriver],
    ['acp', acpDriver],
    ['cli-native', cliNativeDriver],
  ]);
  for (const [k, drv] of extHost.drivers.entries()) {
    if (!map.has(k)) map.set(k, drv);
  }
  return {
    drivers: map,
    extensionHost: extHost,
    get(type) {
      return map.get(String(type || ''));
    },
  };
}

export async function executeSeatWithFallback({
  config,
  seat,
  job,
  allowFallback = true,
  emit = () => {},
  dataDir,
  registry,
}) {
  const reg = registry || (await createDriverRegistry({ dataDir }));
  const chain = [seat.id, ...(allowFallback ? seat.fallback || [] : [])];
  const primaryProvider = config.providers?.[seat.provider];
  const primaryIsLocal = primaryProvider?.type === 'acp' || primaryProvider?.type === 'cli-native';
  const wantsWrite = job.permission === 'write';
  const tried = [];
  let lastResult = null;

  for (let i = 0; i < chain.length; i++) {
    const candidateId = chain[i];
    if (tried.includes(candidateId)) continue;
    tried.push(candidateId);

    const candidateSeat = (config.seats || []).find((s) => s.id === candidateId && s.enabled !== false);
    if (!candidateSeat) continue;
    const providerCfg = config.providers?.[candidateSeat.provider];
    const driver = providerCfg ? reg.get(providerCfg.type) : null;
    if (!providerCfg || !driver) {
      lastResult = { status: 'error', error: `席位 ${candidateSeat.id} 缺少有效驱动配置（${candidateSeat.provider}）` };
      continue;
    }

    // Security guard 1: NEVER downgrade a write task to a read-only seat and claim completed
    if (wantsWrite && (candidateSeat.permission !== 'write' || !driver.capabilities?.write)) {
      lastResult = {
        status: 'error',
        error: `席位 ${candidateSeat.id} 不具备写权限，不能承接写任务（delegate）。`,
      };
      continue;
    }

    // Security guard 2: NEVER silently exfiltrate tasks/files across trust boundaries or distinct API providers on fallback
    if (i > 0 && !seat.allowCrossTrustFallback) {
      if (primaryIsLocal && providerCfg.type === 'openai-compat') {
        lastResult = {
          status: 'error',
          error: `已拦截跨信任域降级：本地席位 ${seat.id} 不可自动转发至云端 API 席位 ${candidateSeat.id}。`,
        };
        continue;
      }
      if (providerCfg.type === 'openai-compat' && candidateSeat.provider !== seat.provider) {
        lastResult = {
          status: 'error',
          error: `已拦截跨提供商降级：席位 ${seat.id} (${seat.provider}) 不可未经授权自动转发至另一家 API (${candidateSeat.provider})。`,
        };
        continue;
      }
    }

    const effectivePermission = wantsWrite ? 'write' : 'read-only';
    const res = await driver.run(
      {
        ...job,
        seat: candidateSeat,
        providerCfg,
        model: job.modelOverride || candidateSeat.model || '',
        permission: effectivePermission,
        dataDir,
      },
      emit
    );

    const enriched = {
      ...res,
      executedSeatId: candidateSeat.id,
      executedSeatName: candidateSeat.name,
      executedSeatRole: candidateSeat.roleTitle,
      executedSeatColor: candidateSeat.color,
      executedSeatAvatar: candidateSeat.avatar,
      fallbackFrom: i > 0 ? seat.id : null,
      fallbackReason: i > 0 ? lastResult?.error || '' : null,
    };

    if (enriched.status === 'completed' || !isFallbackableError(enriched) || i === chain.length - 1) {
      await reg.extensionHost.emitJobComplete({
        seat: candidateSeat,
        requestedSeat: seat,
        job,
        result: enriched,
      });
      return enriched;
    }

    lastResult = enriched;
    emit({ type: 'progress', text: `${candidateSeat.name} 不可用，自动降级至下一个备选席位…` });
  }

  const finalErr = lastResult || { status: 'error', error: `席位 ${seat.id} 无可用执行驱动` };
  await reg.extensionHost.emitJobComplete({ seat, requestedSeat: seat, job, result: finalErr });
  return finalErr;
}
