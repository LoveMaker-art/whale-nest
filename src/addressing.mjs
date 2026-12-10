import assert from 'node:assert/strict';
import { defineTool, str } from '../vendor/aurabot/src/tools/tools.js';
import { requireManualOwnerTurn } from './native-tool.mjs';
import { syncGreeting } from './greeting.mjs';

const QUOTE_PAIRS = [['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'], ['《', '》']];
const CLEAR_SIGNALS = new Set(['你', '默认', '清空', '恢复默认', '取消称呼', '不用称呼']);

function stripOuterQuotes(value) {
  let text = String(value ?? '').trim();
  let changed = true;
  while (changed && text.length >= 2) {
    changed = false;
    for (const [open, close] of QUOTE_PAIRS) {
      if (text.startsWith(open) && text.endsWith(close)) {
        text = text.slice(open.length, text.length - close.length).trim();
        changed = true;
        break;
      }
    }
  }
  return text;
}

export function normalizeOwnerName(raw) {
  assert.equal(typeof raw, 'string', '称呼须为1–20字符且不含换行或控制字符');
  assert.ok(!/[\r\n\x00-\x1f\x7f]/.test(raw), '称呼须为1–20字符且不含换行或控制字符');
  const cleaned = stripOuterQuotes(raw);
  const length = [...cleaned].length;
  assert.ok(length >= 1 && length <= 20, '称呼须为1–20字符且不含换行或控制字符');
  return cleaned;
}

export function readOwnerName(getConfig) {
  const value = typeof getConfig === 'function' ? getConfig()?.ownerName : getConfig?.ownerName;
  return typeof value === 'string' ? value.trim() : '';
}

export function addressingContextPrompt({ ownerName = '', kind = 'private', owner = false } = {}) {
  const clean = typeof ownerName === 'string' ? ownerName.trim() : '';
  if (kind === 'group') {
    return '【称呼规范 · 群聊隐私隔离】当前在群聊中，严禁在群里喊出私聊约定的专属称呼或昵称，避免社死；对所有人都只用自然的「你」或群内公开昵称/名片，也不要擅自叫「主人」。';
  }
  if (!owner) {
    return '【称呼规范】当前不是主人私聊，自然称呼对方为「你」或公开昵称，严禁使用主人的私聊专属称呼，也不要叫「主人」。';
  }
  if (!clean) {
    return '【称呼规范】当前尚未约定专属称呼。请自然称呼对方为「你」，严禁擅自叫「主人」，也不要把平台昵称或用户名直接当称呼。如果对方回答认人问询或明确说出希望怎么被称呼（例如“叫我XX”），调用 companion_addressing(action=\'set\', name=\'XX\') 持久化保存。';
  }
  return `【称呼规范】你们在私聊中已约定称呼对方为「${clean}」。平时可以自然使用这个称呼，并与「你」交替，不用每句话都刻意重复。若对方明确要求改称呼或取消专属称呼，调用 companion_addressing(action='set'|'clear') 更新。`;
}

export function createAddressingTool(options, { getConfig, setConfig, getPersona, onNameSet } = {}) {
  function refreshGreeting() {
    if (!options?.dataDir) return;
    const persona = getPersona?.();
    if (persona?.body?.trim()) syncGreeting(options, persona);
  }

  function perform(args = {}) {
    const action = args.action ?? 'get';
    const previousOwnerName = readOwnerName(getConfig);
    if (action === 'get') {
      return { ok: true, ownerName: previousOwnerName, hasCustomName: Boolean(previousOwnerName), effectiveFrom: 'immediate' };
    }
    if (action === 'clear') {
      setConfig({ ...getConfig(), ownerName: '' });
      refreshGreeting();
      return { ok: true, ownerName: '', previousOwnerName, cleared: true, effectiveFrom: 'next-turn' };
    }
    assert.equal(action, 'set', '未知称呼操作，仅支持 get/set/clear');
    const raw = args.name;
    if (args.clear === true || (typeof raw === 'string' && !/[\r\n\x00-\x1f\x7f]/.test(raw) && CLEAR_SIGNALS.has(stripOuterQuotes(raw)))) {
      setConfig({ ...getConfig(), ownerName: '' });
      refreshGreeting();
      return { ok: true, ownerName: '', previousOwnerName, cleared: true, effectiveFrom: 'next-turn' };
    }
    const cleaned = normalizeOwnerName(raw);
    setConfig({ ...getConfig(), ownerName: cleaned });
    refreshGreeting();
    onNameSet?.(cleaned);
    return { ok: true, ownerName: cleaned, previousOwnerName, effectiveFrom: 'next-turn' };
  }

  return {
    perform,
    current: () => readOwnerName(getConfig),
    tool() {
      return defineTool({
        name: 'companion_addressing',
        description: '主人私聊专属称呼管理（全端同步、重启持久）：action=get查看当前称呼；action=set设置专属称呼（name为1–20字符，不含换行）；action=clear清空专属称呼恢复自然称呼“你”。仅在用户回答认人问询或明确表达称呼偏好（如“以后叫我XX”“别叫我XX了”）时调用；闲聊提到他人名字绝不误改。严禁在群聊或非主人对话中使用。',
        properties: {
          action: str('get/set/clear，默认get'),
          name: str('action=set时填写的称呼，1–20字符，不含换行'),
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        execute(args, ctx) {
          requireManualOwnerTurn(ctx);
          return perform(args);
        },
      });
    },
  };
}
