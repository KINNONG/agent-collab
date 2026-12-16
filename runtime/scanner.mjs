import fs from 'node:fs';
import path from 'node:path';
import { REGISTRY_DIR, expandHome, loadLocalEnv } from './paths.mjs';

export const CHINA_NPM_REGISTRY = 'https://registry.npmmirror.com';

export function loadAgentRegistry() {
  const p = path.join(REGISTRY_DIR, 'agents.json');
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

export function loadProfilesRegistry() {
  const p = path.join(REGISTRY_DIR, 'profiles.json');
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

export function parseNodeMajor(versionStr = process.version) {
  const m = String(versionStr || '').trim().match(/^v?(\d+)/);
  return m ? Number(m[1]) : 0;
}

function resolveWithHome(rawPath, homeDir) {
  if (!rawPath) return '';
  if (homeDir && (rawPath === '~' || rawPath.startsWith('~/') || rawPath.startsWith('~\\'))) {
    return path.resolve(path.join(homeDir, rawPath.slice(2)));
  }
  return path.resolve(expandHome(rawPath));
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

export function checkPrerequisites(options = {}) {
  const nodeVersion = options.nodeVersion || process.version;
  const nodeMajor = parseNodeMajor(nodeVersion);
  const envPath = options.envPath ?? process.env.PATH ?? '';

  const npmExecutable =
    options.hasNpm !== undefined
      ? (options.hasNpm ? 'npm' : null)
      : options.disableFsProbe
        ? null
        : resolveExecutableOnPath('npm', envPath);

  const gitExecutable =
    options.hasGit !== undefined
      ? (options.hasGit ? 'git' : null)
      : options.disableFsProbe
        ? null
        : resolveExecutableOnPath('git', envPath);

  return {
    node: {
      ok: nodeMajor >= 20,
      version: nodeVersion,
      major: nodeMajor,
      minMajor: 20,
      install: {
        win: 'winget install -e --id OpenJS.NodeJS.LTS',
        mac: 'brew install node',
        docsUrl: 'https://nodejs.org/',
        note: '需要 Node.js >= 20（安装 LTS 版本会自动附带 npm，装完后重开终端生效）',
      },
    },
    npm: {
      ok: Boolean(npmExecutable),
      executable: npmExecutable,
      note: '安装本机 CLI 工具（如 codebuddy / codex / claude）时需要 npm；装 Node.js LTS 会自动附带',
    },
    git: {
      ok: Boolean(gitExecutable),
      executable: gitExecutable,
      optional: true,
      install: {
        win: 'winget install -e --id Git.Git',
        mac: 'xcode-select --install',
        docsUrl: 'https://git-scm.com/downloads',
        note: '可选；若无 git，也可直接从 GitHub 下载 ZIP 压缩包解压使用',
      },
    },
  };
}

export function buildInstallRecipe(agentDef, { nodeMajor = parseNodeMajor(), hasNpm = true } = {}) {
  const install = agentDef?.install || {};
  const login = agentDef?.login || null;
  const npmPackage = install.npm ? String(install.npm) : null;
  const command = npmPackage ? `npm install -g ${npmPackage}` : null;
  const chinaMirrorCommand = npmPackage
    ? `npm install -g ${npmPackage} --registry=${CHINA_NPM_REGISTRY}`
    : null;
  const requiresNodeMajor = install.requiresNodeMajor ? Number(install.requiresNodeMajor) : null;
  const nodeTooOld = Boolean(requiresNodeMajor && nodeMajor > 0 && nodeMajor < requiresNodeMajor);

  return {
    npmPackage,
    command,
    chinaMirrorCommand,
    requiresNodeMajor,
    nodeTooOld,
    needsNpm: Boolean(npmPackage && !hasNpm),
    login: login ? { cmd: login.cmd || null, note: login.note || '' } : null,
    docsUrl: install.docsUrl || null,
    note: install.note || '',
  };
}

export function detectAgentExecutable(agentDef, options = {}) {
  const envPath = options.envPath ?? process.env.PATH ?? '';
  for (const name of agentDef.find || []) {
    const found = resolveExecutableOnPath(name, envPath);
    if (found) return found;
  }
  for (const rawPath of agentDef.paths || []) {
    const abs = resolveWithHome(rawPath, options.homeDir);
    if (isExecutableFile(abs)) return abs;
  }
  return null;
}

export function detectDesktopCompanion(agentDef, options = {}) {
  if (options.disableFsProbe && !options.homeDir) return null;
  const hints = agentDef?.desktopHints;
  if (!hints || !Array.isArray(hints.paths) || !hints.paths.length) return null;
  for (const rawPath of hints.paths) {
    const abs = resolveWithHome(rawPath, options.homeDir);
    try {
      if (fs.existsSync(abs)) {
        return {
          label: hints.label || agentDef.name,
          reason: hints.reason || '',
          matchedPath: abs,
        };
      }
    } catch {}
  }
  return null;
}

export function findAgentDefForProvider(providerCfg = {}, registry = loadAgentRegistry()) {
  const agents = registry?.agents || [];
  if (providerCfg.agentId) {
    const byId = agents.find((a) => a.id === providerCfg.agentId);
    if (byId) return byId;
  }
  if (providerCfg.cliKind && providerCfg.cliKind !== 'generic') {
    const byKind = agents.find((a) => a.cliKind === providerCfg.cliKind || a.id === providerCfg.cliKind);
    if (byKind) return byKind;
  }
  const cmd = String(providerCfg.command || '').trim();
  if (cmd) {
    const base = path.basename(cmd).replace(/\.(?:exe|cmd|bat|com|mjs|cjs)$/i, '').toLowerCase();
    const byCmd = agents.find(
      (a) =>
        a.id.toLowerCase() === base ||
        (a.find || []).some((f) => String(f).toLowerCase() === base)
    );
    if (byCmd) return byCmd;
  }
  return null;
}

export function buildSeatRemediation(seat, providerCfg, healthResult, options = {}) {
  if (healthResult?.ok) return null;
  const errText = String(healthResult?.error || '');
  const registry = options.agentRegistry || loadAgentRegistry();
  const prerequisites = options.prerequisites || checkPrerequisites(options);

  if (providerCfg?.type === 'openai-compat') {
    const envKey = String(providerCfg.apiKey || '').replace(/^env:/, '').trim() || 'API_KEY';
    if (/缺少环境变量|未找到 API Key|HTTP 401|HTTP 403/i.test(errText)) {
      return {
        kind: 'set_api_key',
        envKey,
        summary: `请检查或补填 ${envKey} 到本机 ~/.agent-collab/.env（可重新运行 agent-collab init 写入）`,
        note: '密钥仅保存在你本机 .env，不会写入日志或上传',
      };
    }
    return {
      kind: 'check_api',
      summary: `请检查网络连通性、账户余额或接口地址（${providerCfg.baseUrl || '未配置 baseUrl'}）`,
    };
  }

  if (providerCfg?.type === 'acp' || providerCfg?.type === 'cli-native') {
    const agentDef = findAgentDefForProvider(providerCfg, registry);
    if (agentDef) {
      const recipe = buildInstallRecipe(agentDef, {
        nodeMajor: prerequisites.node.major,
        hasNpm: prerequisites.npm.ok,
      });
      const isMissingCmd = /未找到命令|ENOENT|not found|未配置 (?:ACP|CLI) 命令/i.test(errText);
      const isAuthErr = !isMissingCmd && /authentication required|unauthorized|not logged in|尚未登录|未登录|请先.*登录/i.test(errText);
      if (isAuthErr) {
        return {
          kind: 'login',
          agentId: agentDef.id,
          agentName: agentDef.name,
          summary: recipe.login?.cmd
            ? `请先在终端运行 \`${recipe.login.cmd}\` 完成账号登录`
            : `请先在 ${agentDef.name} 客户端完成登录`,
          login: recipe.login,
          docsUrl: recipe.docsUrl,
        };
      }
      return {
        kind: 'install_cli',
        agentId: agentDef.id,
        agentName: agentDef.name,
        summary: recipe.command
          ? `未找到 ${agentDef.name} 命令行，征得同意后可运行：${recipe.command}`
          : `未找到 ${agentDef.name}，请参考官方文档安装：${recipe.docsUrl || ''}`,
        ...recipe,
      };
    }
    return {
      kind: 'check_config',
      summary: `未找到命令 ${providerCfg.command || ''}，请确认该工具已安装并加入系统 PATH`,
    };
  }

  return {
    kind: 'check_config',
    summary: errText || '请检查该席位的驱动或扩展配置',
  };
}

export function scanEnvironment(options = {}) {
  const registry = options.agentRegistry || loadAgentRegistry();
  const profiles = options.profilesRegistry || loadProfilesRegistry();
  const localEnv = options.localEnv || loadLocalEnv(options.dataDir);
  const procEnv = options.procEnv || process.env;
  const prerequisites = checkPrerequisites(options);

  const detectedAgents = [];
  const missingAgents = [];
  const companionHints = [];

  for (const def of registry.agents || []) {
    const executable = options.disableFsProbe ? null : detectAgentExecutable(def, options);
    const installRecipe = buildInstallRecipe(def, {
      nodeMajor: prerequisites.node.major,
      hasNpm: prerequisites.npm.ok,
    });
    if (executable) {
      detectedAgents.push({ ...def, executable, available: true, installRecipe });
    } else {
      const desktopCompanion = detectDesktopCompanion(def, options);
      missingAgents.push({
        ...def,
        executable: null,
        available: false,
        installRecipe,
        desktopCompanion,
      });
      if (desktopCompanion) {
        companionHints.push({
          agentId: def.id,
          agentName: def.name,
          desktopLabel: desktopCompanion.label,
          reason: desktopCompanion.reason,
          installRecipe,
        });
      }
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
    platform: options.platform || process.platform,
    nodeVersion: prerequisites.node.version,
    prerequisites,
    detectedAgents,
    missingAgents,
    companionHints,
    detectedApiProviders,
    zeroInstallAlternative:
      '如果不想安装任何本机命令行工具，只需填 1 个国内聚合 API Key（如硅基流动 SILICONFLOW_API_KEY 或火山方舟 ARK_API_KEY），即可零安装同时拉起多个异构国产模型。',
  };
}
