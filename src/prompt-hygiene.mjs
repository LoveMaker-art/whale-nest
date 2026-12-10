const PROTECTED_PREFIXES = ['tool:', 'whalenest-', 'aurabot-'];
const PROTECTED_NAMES = new Set([
  'harness:identity',
  'working-directory:current',
  'sandbox:policy',
  'approval:policy',
]);

const CODING_AGENT_PREFIX_RE = /You are a coding agent powered by/i;
const ROOT_LEAD_IDENTITY_RE = /Your name is "lead"/i;

function isProtectedName(name) {
  if (typeof name !== 'string' || !name) return false;
  if (PROTECTED_NAMES.has(name)) return true;
  return PROTECTED_PREFIXES.some(prefix => name.startsWith(prefix));
}

function shouldDropSection(section) {
  if (!section || typeof section !== 'object') return false;
  if (isProtectedName(section.name)) return false;
  if (section.name === 'ui:deliverable-file-references') return true;
  if (section.name === 'deployment:persona-prefix' && CODING_AGENT_PREFIX_RE.test(String(section.text ?? ''))) {
    return true;
  }
  return false;
}

function shouldDropContext(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (isProtectedName(entry.name)) return false;
  if (entry.name === 'subagent:identity' && ROOT_LEAD_IDENTITY_RE.test(String(entry.text ?? ''))) {
    return true;
  }
  return false;
}

/**
 * Pure filter over a DSH prompt assembly for Whale Nest managed scopes.
 * Removes conflicting coding-agent / IDE / root-lead boilerplate while
 * preserving all tool disciplines, safety/sandbox policies, and custom sections.
 */
export function sanitizePromptAssembly(assembly) {
  if (!assembly || typeof assembly !== 'object') return assembly;
  return {
    ...assembly,
    ...(Array.isArray(assembly.sections) ? { sections: assembly.sections.filter(s => !shouldDropSection(s)) } : {}),
    ...(Array.isArray(assembly.contexts) ? { contexts: assembly.contexts.filter(c => !shouldDropContext(c)) } : {}),
  };
}

/**
 * Compact (<= 120 chars) tail persona echo dynamically using the active persona name.
 */
export function personaEchoText(personaName, { channel = 'clawchat', kind } = {}) {
  const prefix = '【本会话角色回声】当前你是「';
  const suffix = channel === 'qq' && kind === 'group'
    ? '」。遵循：事实、安全、工具纪律与用户明确要求 > 角色风格 > 历史旧口吻；群聊更轻快短促，闲聊随手短句不写客服小作文，正事稳重清晰。'
    : '」。遵循：事实、安全、工具纪律与用户明确要求 > 角色风格 > 历史旧口吻；闲聊随手短句松弛自然，单条直发或拆短气泡，不写客服小作文，正事稳重清晰。';
  const maxNameLen = Math.max(1, 120 - prefix.length - suffix.length);
  const rawName = String(personaName ?? '').replace(/[\r\n]+/g, ' ').trim() || '当前伙伴';
  const name = [...rawName].slice(0, maxNameLen).join('');
  return `${prefix}${name}${suffix}`;
}

/**
 * Register the DSH official `system-prompt/assemble` waterfall hook.
 * Only filters assemblies whose scope belongs to Whale Nest; passes everything else through untouched.
 */
export function installPromptHygiene(ctx, { isManagedScope } = {}) {
  if (typeof ctx?.on !== 'function') return () => {};
  const off = ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const invokeNext = typeof next === 'function' ? () => next() : () => Promise.resolve(assembly);
    let managed = false;
    try {
      const base = context && typeof context === 'object' ? context : {};
      const agent = base.agent ?? base.scope;
      managed = typeof isManagedScope === 'function'
        ? Boolean(isManagedScope({ ...base, agent, scope: base.scope ?? agent }))
        : true;
    } catch {
      managed = false;
    }
    const resolved = await invokeNext();
    if (!managed) return resolved;
    try {
      return sanitizePromptAssembly(resolved ?? assembly);
    } catch {
      return resolved ?? assembly;
    }
  });
  return typeof off === 'function' ? off : () => {};
}
