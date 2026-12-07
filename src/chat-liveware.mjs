import assert from 'node:assert/strict';
import {join} from 'node:path';
import {defineTool} from '../vendor/aurabot/src/tools/tools.js';
import {nativeOperationId,requireManualOwnerTurn} from './native-tool.mjs';
import {resolveDeliveryTarget} from './routing.mjs';
import {readState} from './state.mjs';
import {stickerTurn} from './sticker-material.mjs';
import {isVoiceInput} from './voice-history.mjs';

export function realtimeCallUrl(options, route = options.clawchat?.route) {
  if (!options.realtime?.enabled || route?.channel !== 'clawchat'
    || !resolveDeliveryTarget(options,{origin:route}).ok) return null;
  try {
    const entry = readState(join(options.dataDir,'call-liveware.json'),null);
    if (entry && (entry.binding !== route.account || entry.owner !== route.sender)) return null;
    const url = new URL(entry?.url ?? options.realtime.publicOrigin);
    if (url.protocol !== 'https:' || !/^app-[a-z0-9-]+\.apps\.clawling\.io$/.test(url.hostname)
      || url.username || url.password || url.port || url.search || url.hash || url.pathname !== '/') return null;
    if (entry?.appId && entry.appId !== url.hostname.split('.')[0]) return null;
    return url.href;
  } catch { return null; }
}

export function realtimeCallTool(options, route, sessionId) {
  return defineTool({
    name:'open_realtime_call',
    description:'主人在当前 ClawChat 私聊想打电话、连麦、语音聊聊或打开通话入口时，获取该实例已登记的私有通话卡片链接（若主人只是聊起电话话题或明确说不想打则不要调用）。返回后把原链接放在最终消息的独立一行，让主人点击进入并开始通话。普通语音消息用 send_voice。',
    properties:{},
    render:(_args,result)=>[{type:'text',text:result.url?result.message+'\n'+result.url:result.message}],
    execute(_args, exec) {
      nativeOperationId(exec);
      requireManualOwnerTurn(exec);
      assert.equal(String(exec.agent.id),String(sessionId),'通话入口需要当前私聊');
      const turn = stickerTurn(exec,options,route,sessionId);
      assert.ok(!isVoiceInput(turn.message.source?.connectInputId),'当前已在实时通话中');
      if(options.realtime?.sessionEnabled===false)return {ok:false,message:'实时通话暂时维护中，聊天和普通语音消息仍可使用。'};
      const url = realtimeCallUrl(options,route);
      return url ? {ok:true,url,message:'点开鲸栖通话卡片后，按页面里的通话按钮。'}
        : {ok:false,message:'私有通话入口暂未就绪。'};
    },
  });
}
