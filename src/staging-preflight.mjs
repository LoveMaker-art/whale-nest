import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { queryPlatformPlugins } from './platform-query.mjs';
import { livewareCommands } from './liveware-command.mjs';
import { startupStatus } from './startup-state.mjs';
import { isLegacyDefaultPersonaBody } from './persona-management.mjs';
import { parsePersona } from '../vendor/aurabot/src/persona/personas.js';

const execFileAsync = promisify(execFile);
const sha = value => createHash('sha256').update(value).digest('hex');

export const RUNTIME_DSH_PLUGIN = 'clawling.runtime.deepseek-harness';
export const EXPOSURE_LIVEWARE_PLUGIN = 'clawling.exposure.liveware';
export const WHALENEST_PLUGIN = 'whalenest.runtime.deepseek-harness';
export const REQUIRED_PLUGINS = [RUNTIME_DSH_PLUGIN, EXPOSURE_LIVEWARE_PLUGIN, WHALENEST_PLUGIN];
export const REQUIRED_LIVEWARE_APPS = ['鲸栖通话', '鲸栖歌曲'];
export const REQUIRED_STARTUP_FLAGS = [
  'baseReady',
  'avatarSettled',
  'callSettled',
  'songSettled',
  'qqAllowed',
  'backgroundAllowed',
];

export function findLegacySupervisordConfs(supervisordDir) {
  const dirs = Array.isArray(supervisordDir) ? supervisordDir : [supervisordDir];
  const found = [];
  for (const rawDir of new Set(dirs.filter(Boolean))) {
    const dir = resolve(rawDir);
    if (!existsSync(dir)) continue;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if ((entry.isFile() || entry.isSymbolicLink()) && /^whalenest-.*\.conf$/.test(entry.name)) {
        found.push(join(dir, entry.name));
      }
    }
  }
  return found.sort();
}

export function findExposurePluginBundle(dirs = []) {
  for (const rawDir of dirs) {
    if (!rawDir || !existsSync(rawDir)) continue;
    let entries;
    try { entries = readdirSync(rawDir, { withFileTypes: true }); } catch { continue; }
    const matches = entries
      .filter(e => e.isFile() && /^clawling\.exposure\.liveware.*\.connect-plugin$/.test(e.name))
      .map(e => join(rawDir, e.name))
      .sort();
    if (matches.length) return matches.at(-1);
  }
  return null;
}

function shellQuote(value) {
  const text = String(value ?? '');
  if (!text) return "''";
  return /^[a-zA-Z0-9_./:@=-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
}

export function buildExposureInstallCommand({ connectBin, connectConfigPath, bundlePath } = {}) {
  const bin = shellQuote(connectBin || '/usr/local/bin/clawchat-connect');
  const cfgFlag = connectConfigPath ? ` --config ${shellQuote(connectConfigPath)}` : '';
  if (bundlePath) {
    return `${bin} plugin install ${shellQuote(bundlePath)}${cfgFlag} && ${bin} plugin enable ${EXPOSURE_LIVEWARE_PLUGIN}${cfgFlag}`;
  }
  return `${bin} plugin install /path/to/clawling.exposure.liveware*.connect-plugin${cfgFlag} && ${bin} plugin enable ${EXPOSURE_LIVEWARE_PLUGIN}${cfgFlag}`;
}

export function parsePluginListOutput(stdout) {
  const text = String(stdout ?? '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.plugins) ? parsed.plugins : null;
    if (list) {
      return list
        .filter(item => item && typeof item.pluginId === 'string')
        .map(item => ({
          pluginId: item.pluginId,
          version: typeof item.version === 'string' ? item.version : null,
          status: typeof item.status === 'string' ? item.status.toLowerCase() : 'unknown',
        }));
    }
  } catch { /* fall through to human-readable line parser */ }

  const rawLines = text.split(/\r?\n/);
  const hasBulletHeaders = rawLines.some(line => /^-\s+[a-z0-9_-]+\.[a-z0-9._-]+/i.test(line));
  const rows = [];
  for (const line of rawLines) {
    if (!line.trim()) continue;
    if (hasBulletHeaders) {
      const m = line.match(/^-\s+([a-z0-9_-]+\.[a-z0-9._-]+)(?:@([^\s\[\]]+))?\s*(?:\[([^\]]+)\])?/i);
      if (!m) continue;
      const rawStatus = m[3] ? m[3].trim().toLowerCase() : 'unknown';
      rows.push({
        pluginId: m[1],
        version: m[2] ? m[2].trim() : null,
        status: rawStatus === 'enabled' ? 'active' : rawStatus,
      });
      continue;
    }
    if (/^\s+/.test(line)) continue;
    const trimmed = line.trim();
    const idMatch = trimmed.match(/^([a-z0-9_-]+\.[a-z0-9._-]+)\b/i);
    if (!idMatch) continue;
    const pluginId = idMatch[1];
    const verMatch = trimmed.match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/);
    const statusMatch = trimmed.match(/\b(active|inactive|disabled|installed|error|enabled)\b/i);
    const rawStatus = statusMatch ? statusMatch[1].toLowerCase() : 'unknown';
    rows.push({
      pluginId,
      version: verMatch ? verMatch[1] : null,
      status: rawStatus === 'enabled' ? 'active' : rawStatus,
    });
  }
  return rows;
}

export function inspectPersonaText(rawText, source = 'unknown') {
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  const issues = [];
  if (!text) {
    issues.push('默认人格正文为空');
  } else {
    const parsed = parsePersona('dafeiyu-original', text);
    const body = parsed.body;
    const normalizedSource = typeof source === 'string' ? source.replaceAll('\\', '/') : '';
    const isOriginalPersonaFile = normalizedSource === 'dafeiyu-original.md' || normalizedSource.endsWith('/dafeiyu-original.md');
    if (isOriginalPersonaFile && (!parsed.name || parsed.name === 'dafeiyu-original')) {
      issues.push('默认人格 dafeiyu-original.md 缺少 frontmatter 名称声明（要求 frontmatter 声明 name: 鲸鱼娘），避免显示名泄漏内部 ID');
    }
    if (body.includes('大肥鱼')) issues.push('默认人格仍包含旧昵称“大肥鱼”');
    if (body.includes('主人')) issues.push('默认人格仍包含硬编码“主人”');
    if (isLegacyDefaultPersonaBody(body)) issues.push('默认人格命中旧版出厂默认哈希，尚未升级为新版温柔鲸鱼娘');
    if (!body.includes('鲸鱼娘')) issues.push('默认人格未声明“鲸鱼娘”身份');
  }
  return {
    ok: issues.length === 0,
    source,
    sha256: text ? sha(text) : null,
    issues,
  };
}

export function inspectGreetingTemplate(rawText, source = 'unknown') {
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  const issues = [];
  if (!text) {
    issues.push('greeting.md 正文为空');
  } else {
    if (!/(?:无视[^。\n]*语言|一律[^。\n]*中文|强制[^。\n]*中文|纯中文|自然中文)/.test(text)) {
      issues.push('greeting.md 缺少中文开场约束');
    }
    if (/默认[^。\n]*称[“"「]?主人|预设[^。\n]*主人/.test(text)) {
      issues.push('greeting.md 仍包含默认“主人”预设称呼');
    }
    if (/(?:我是|叫我|昵称)[^。\n]{0,4}大肥鱼/.test(text)) {
      issues.push('greeting.md 仍包含旧昵称“大肥鱼”自我介绍');
    }
  }
  return {
    ok: issues.length === 0,
    source,
    sha256: text ? sha(text) : null,
    issues,
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function inspectAurabotConfig(rawText, sourceOrOpts = null, maybeOpts = null) {
  const opts = isPlainObject(sourceOrOpts)
    ? sourceOrOpts
    : isPlainObject(maybeOpts)
      ? maybeOpts
      : {};
  const source = isPlainObject(sourceOrOpts) ? (sourceOrOpts.source ?? null) : (sourceOrOpts ?? null);
  const qqEnabled = opts.qqEnabled === true;
  if (rawText === null || rawText === undefined) {
    return { ok: true, exists: false, source, issues: [] };
  }
  const issues = [];
  let parsed;
  try {
    parsed = JSON.parse(String(rawText));
  } catch (error) {
    issues.push(`aurabot/config.json 不是合法 JSON：${error?.message ?? String(error)}`);
    return { ok: false, exists: true, source, issues };
  }
  if (!isPlainObject(parsed)) {
    const actualType = parsed === null ? 'null' : Array.isArray(parsed) ? 'array' : typeof parsed;
    issues.push(`aurabot/config.json 根节点必须为普通 JSON 对象，当前为 ${actualType}`);
  } else {
    if (Object.hasOwn(parsed, 'persona') && !isPlainObject(parsed.persona)) {
      const actualType = parsed.persona === null ? 'null' : Array.isArray(parsed.persona) ? 'array' : typeof parsed.persona;
      issues.push(`aurabot/config.json 的 persona 字段必须为普通对象（例如 {"current":"dafeiyu-original"}），当前为 ${actualType}，否则会导致 BUSINESS_INITIALIZATION_FAILED`);
    }
    if (typeof parsed.ownerQQ !== 'string' || !/^\d+$/.test(parsed.ownerQQ)) {
      const actualDesc = !Object.hasOwn(parsed, 'ownerQQ')
        ? '缺失'
        : typeof parsed.ownerQQ === 'string'
          ? JSON.stringify(parsed.ownerQQ)
          : `${parsed.ownerQQ === null ? 'null' : Array.isArray(parsed.ownerQQ) ? 'array' : typeof parsed.ownerQQ}`;
      issues.push(`aurabot/config.json 的 ownerQQ 字段必须存在且为纯数字字符串（例如 "1"），当前为 ${actualDesc}，否则会导致启动失败`);
    }
    if (qqEnabled !== true && parsed.enabled === true) {
      issues.push('aurabot/config.json 的 enabled 在未启用 QQ 通道时必须为 false，否则新克隆首启会触发 QQ requires explicit channel configuration 失败');
    }
  }
  return {
    ok: issues.length === 0,
    exists: true,
    source,
    issues,
  };
}

export function resolveSupervisordDirs({ supervisordDir, home, fallbackHome = homedir() } = {}) {
  if (supervisordDir) return [resolve(supervisordDir)];
  const explicitHome = typeof home === 'string' && home.trim() ? home.trim() : null;
  if (explicitHome) {
    const resolvedHome = resolve(explicitHome);
    const hostHome = basename(resolvedHome) === '.dsh' ? dirname(resolvedHome) : resolvedHome;
    return [join(hostHome, '.clawling/supervisord')];
  }
  return [...new Set([join(fallbackHome, '.clawling/supervisord'), '/home/node/.clawling/supervisord'])];
}

function releaseOfficialPluginDirs(homeDir) {
  if (!homeDir) return [];
  const releasesRoot = join(homeDir, '.clawnest-integrations/deepseek-harness/releases');
  if (!existsSync(releasesRoot)) return [];
  try {
    return readdirSync(releasesRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
      .reverse()
      .map(name => join(releasesRoot, name, 'official-plugins'));
  } catch {
    return [];
  }
}

export function defaultOfficialPluginsDirs({ connectConfigPath, cwd, repoRoot, homeDir = homedir() } = {}) {
  const dirs = [];
  dirs.push(...releaseOfficialPluginDirs(homeDir));
  if (homeDir !== '/home/node') dirs.push(...releaseOfficialPluginDirs('/home/node'));
  if (homeDir) dirs.push(join(homeDir, 'official-plugins'));
  dirs.push('/home/node/official-plugins');
  if (connectConfigPath) dirs.push(join(dirname(connectConfigPath), 'official-plugins'));
  if (cwd) dirs.push(join(cwd, 'official-plugins'));
  if (repoRoot) dirs.push(join(repoRoot, 'official-plugins'));
  return [...new Set(dirs)];
}

function resolveInstanceOptions({ instancePath, instanceOptions }) {
  if (instanceOptions) return { options: instanceOptions, path: instancePath ?? null };
  if (instancePath) {
    if (!existsSync(instancePath)) {
      throw new Error(`指定的 instance.json 不存在: ${instancePath}`);
    }
    return { options: JSON.parse(readFileSync(instancePath, 'utf8')), path: instancePath };
  }
  const candidates = [
    process.env.DSH_HOME ? join(process.env.DSH_HOME, 'companion/aurabot-v1/instance.json') : null,
    join(homedir(), '.dsh/companion/aurabot-v1/instance.json'),
  ].filter(Boolean);
  for (const file of candidates) {
    if (existsSync(file)) {
      return { options: JSON.parse(readFileSync(file, 'utf8')), path: file };
    }
  }
  return { options: null, path: null };
}

async function defaultListPlugins({ connectBin, connectConfigPath, skipHttp = false }) {
  if (!skipHttp && connectConfigPath) {
    try {
      const rows = await queryPlatformPlugins(connectConfigPath);
      if (Array.isArray(rows)) return rows;
    } catch { /* fall back to CLI plugin list */ }
  }
  const bin = connectBin || '/usr/local/bin/clawchat-connect';
  const args = ['plugin', 'list', ...(connectConfigPath ? ['--config', connectConfigPath] : [])];
  const { stdout } = await execFileAsync(bin, args, {
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 2 * 1024 * 1024,
    env: {
      ...process.env,
      WHALENEST_SOURCE_INSTANCE: '',
      ...(connectConfigPath ? { CLAWCHAT_CONNECT_CONFIG: connectConfigPath } : {}),
    },
  });
  return parsePluginListOutput(stdout);
}

async function defaultListLivewareApps(options) {
  const raw = await livewareCommands(options).listApps();
  return Array.isArray(raw) ? raw : Array.isArray(raw?.apps) ? raw.apps : [];
}

export async function runStagingPreflight(params = {}, deps = {}) {
  const repoRoot = resolve(params.repoRoot ?? fileURLToPath(new URL('../', import.meta.url)));
  const cloned = Boolean(params.cloned);
  const expectVersion = params.expectVersion ? String(params.expectVersion).trim() : null;
  const resolved = resolveInstanceOptions(params);
  const options = resolved.options;
  const connectBin = params.connectBin ?? options?.clawchat?.delivery?.connectBin ?? '/usr/local/bin/clawchat-connect';
  const connectConfigPath = params.connectConfigPath ?? options?.clawchat?.delivery?.configPath ?? null;
  const officialDirs = params.officialPluginsDirs ?? defaultOfficialPluginsDirs({
    connectConfigPath,
    cwd: options?.cwd,
    repoRoot,
  });

  const failures = [];

  // 1. Plugins check
  let pluginRows = [];
  let pluginQueryError = null;
  try {
    pluginRows = deps.listPlugins
      ? await deps.listPlugins()
      : await defaultListPlugins({ connectBin, connectConfigPath, skipHttp: Boolean(params.skipHttp) });
  } catch (error) {
    pluginQueryError = error?.message ?? String(error);
  }

  const byId = new Map((Array.isArray(pluginRows) ? pluginRows : []).map(r => [r.pluginId, r]));
  const missing = [];
  const inactive = [];
  for (const id of REQUIRED_PLUGINS) {
    const row = byId.get(id);
    if (!row) missing.push(id);
    else if (String(row.status).toLowerCase() !== 'active') inactive.push({ pluginId: id, status: row.status });
  }

  let remediation = null;
  if (missing.includes(EXPOSURE_LIVEWARE_PLUGIN) || inactive.some(item => item.pluginId === EXPOSURE_LIVEWARE_PLUGIN)) {
    const bundlePath = deps.findExposureBundle
      ? deps.findExposureBundle(officialDirs)
      : findExposurePluginBundle(officialDirs);
    remediation = {
      pluginId: EXPOSURE_LIVEWARE_PLUGIN,
      bundlePath,
      installCommand: buildExposureInstallCommand({ connectBin, connectConfigPath, bundlePath }),
    };
  }

  const pluginsCheck = {
    ok: !pluginQueryError && missing.length === 0 && inactive.length === 0,
    required: REQUIRED_PLUGINS,
    found: REQUIRED_PLUGINS.map(id => byId.get(id) ?? null).filter(Boolean),
    missing,
    inactive,
    ...(pluginQueryError ? { error: pluginQueryError } : {}),
    ...(remediation ? { remediation } : {}),
  };
  if (!pluginsCheck.ok) {
    failures.push({
      check: 'plugins',
      message: pluginQueryError
        ? `插件状态查询失败：${pluginQueryError}`
        : `必需插件未就绪（缺失: ${missing.join(', ') || '无'}；未激活: ${inactive.map(x => `${x.pluginId}=${x.status}`).join(', ') || '无'}）`,
      ...(remediation ? { remediation } : {}),
    });
  }

  // 2. Version check (optional)
  const wnRow = byId.get(WHALENEST_PLUGIN) ?? null;
  const versionCheck = expectVersion
    ? {
      ok: Boolean(wnRow && wnRow.version === expectVersion),
      expected: expectVersion,
      actual: wnRow?.version ?? null,
    }
    : { ok: true, skipped: true, actual: wnRow?.version ?? null };
  if (!versionCheck.ok) {
    failures.push({
      check: 'version',
      message: `鲸栖版本不匹配：期望 ${expectVersion}，实际 ${wnRow?.version ?? '未安装'}`,
    });
  }

  // 3. Default persona check
  const personaInput = deps.readPersona
    ? deps.readPersona()
    : (() => {
      const instancePersona = options?.dataDir ? join(options.dataDir, 'aurabot/personas/dafeiyu-original.md') : null;
      const file = params.personaPath
        ?? (instancePersona && existsSync(instancePersona) ? instancePersona : join(repoRoot, 'src/assets/whale-girl-persona.md'));
      return { source: file, text: existsSync(file) ? readFileSync(file, 'utf8') : '' };
    })();
  const personaCheck = inspectPersonaText(personaInput.text, personaInput.source);
  if (!personaCheck.ok) {
    failures.push({ check: 'persona', message: personaCheck.issues.join('；') });
  }

  // 4. Greeting template check
  const greetingInput = deps.readGreeting
    ? deps.readGreeting()
    : (() => {
      const instanceGreeting = options?.cwd ? join(options.cwd, 'clawchat/greeting.md') : null;
      const file = params.greetingPath
        ?? (instanceGreeting && existsSync(instanceGreeting) ? instanceGreeting : join(repoRoot, 'src/assets/greeting.md'));
      return { source: file, text: existsSync(file) ? readFileSync(file, 'utf8') : '' };
    })();
  const greetingCheck = inspectGreetingTemplate(greetingInput.text, greetingInput.source);
  if (!greetingCheck.ok) {
    failures.push({ check: 'greeting', message: greetingCheck.issues.join('；') });
  }

  // 5. Aurabot config format guard (if aurabot/config.json exists)
  const aurabotConfigInput = deps.readAurabotConfig
    ? deps.readAurabotConfig()
    : (() => {
      const file = params.aurabotConfigPath
        ?? (options?.dataDir ? join(options.dataDir, 'aurabot/config.json') : null);
      if (!file || !existsSync(file)) return { source: file, text: null };
      try {
        return { source: file, text: readFileSync(file, 'utf8') };
      } catch (error) {
        return { source: file, error: error?.message ?? String(error) };
      }
    })();
  const qqEnabled = options?.qq?.enabled === true;
  const aurabotConfigCheck = aurabotConfigInput?.error
    ? { ok: false, exists: true, source: aurabotConfigInput.source ?? null, issues: [`读取 aurabot/config.json 失败：${aurabotConfigInput.error}`] }
    : inspectAurabotConfig(aurabotConfigInput?.text ?? null, aurabotConfigInput?.source ?? null, { qqEnabled });
  if (!aurabotConfigCheck.ok) {
    failures.push({ check: 'aurabotConfig', message: aurabotConfigCheck.issues.join('；') });
  }

  // 6. Legacy supervisord config check (MC-5 wipes .clawling/ on publish)
  const supervisordDirs = resolveSupervisordDirs({
    supervisordDir: params.supervisordDir,
    home: options?.home,
  });
  const rawLegacyConfs = deps.listLegacySupervisordConfs
    ? await deps.listLegacySupervisordConfs(supervisordDirs[0], supervisordDirs)
    : findLegacySupervisordConfs(supervisordDirs);
  const legacyConfs = Array.isArray(rawLegacyConfs) ? [...rawLegacyConfs].sort() : [];
  const supervisordCleanCheck = {
    ok: legacyConfs.length === 0,
    dir: supervisordDirs[0],
    found: legacyConfs,
    ...(legacyConfs.length > 0
      ? {
        remediation: `请移除残留的旧 supervisord 配置（rm -f ${legacyConfs.map(shellQuote).join(' ')}），改为由鲸栖插件原生托管随从服务，避免依赖会被平台 MC-5 清空的 .clawling/supervisord/ 目录。`,
      }
      : {}),
  };
  if (!supervisordCleanCheck.ok) {
    failures.push({
      check: 'supervisordClean',
      message: `检测到残留的旧 supervisord 配置（${legacyConfs.length} 个）：${legacyConfs.join(', ')}；请移除这些文件以脱离会被平台 MC-5 清空的 .clawling/supervisord/ 目录`,
      remediation: supervisordCleanCheck.remediation,
    });
  }

  const checks = {
    plugins: pluginsCheck,
    version: versionCheck,
    persona: personaCheck,
    greeting: greetingCheck,
    aurabotConfig: aurabotConfigCheck,
    supervisordClean: supervisordCleanCheck,
  };

  // 6 & 7. Cloned mode checks
  if (cloned) {
    let startupCheck;
    if (!options) {
      startupCheck = { ok: false, error: '未找到 instance.json，无法校验克隆机启动就绪态' };
    } else {
      const status = deps.getStartupStatus ? deps.getStartupStatus(options) : startupStatus(options);
      const unready = REQUIRED_STARTUP_FLAGS.filter(flag => status?.[flag] !== true);
      startupCheck = {
        ok: unready.length === 0,
        requiredFlags: REQUIRED_STARTUP_FLAGS,
        unready,
        status,
      };
    }
    checks.startup = startupCheck;
    if (!startupCheck.ok) {
      failures.push({
        check: 'startup',
        message: startupCheck.error ?? `克隆机就绪态未全绿：${startupCheck.unready.join(', ')}`,
      });
    }

    let appsCheck;
    try {
      const rawApps = deps.listLivewareApps
        ? await deps.listLivewareApps(options)
        : await defaultListLivewareApps(options);
      const apps = Array.isArray(rawApps) ? rawApps : Array.isArray(rawApps?.apps) ? rawApps.apps : [];
      const names = apps.map(app => app?.name).filter(Boolean);
      const missingApps = REQUIRED_LIVEWARE_APPS.filter(name => !names.includes(name));
      appsCheck = {
        ok: missingApps.length === 0,
        required: REQUIRED_LIVEWARE_APPS,
        found: names,
        missing: missingApps,
      };
    } catch (error) {
      appsCheck = {
        ok: false,
        required: REQUIRED_LIVEWARE_APPS,
        found: [],
        missing: [...REQUIRED_LIVEWARE_APPS],
        error: error?.message ?? String(error),
      };
    }
    checks.livewareApps = appsCheck;
    if (!appsCheck.ok) {
      failures.push({
        check: 'livewareApps',
        message: appsCheck.error
          ? `Liveware 应用列表查询失败：${appsCheck.error}`
          : `缺少必需 Liveware 应用：${appsCheck.missing.join(', ')}`,
      });
    }
  }

  return {
    ok: failures.length === 0,
    mode: cloned ? 'cloned' : 'staging',
    checkedAt: new Date().toISOString(),
    instancePath: resolved.path,
    checks,
    failures,
  };
}
