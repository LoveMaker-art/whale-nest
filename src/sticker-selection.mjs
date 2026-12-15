import {statSync} from 'node:fs';
import {basename,join} from 'node:path';
import {hash} from './routing.mjs';
import {readState,writeState} from './state.mjs';
import {stickerPath,NEVER_RANDOM} from './aurabot-stickers.generated.mjs';

const legacyScenes = ['庆祝','安慰','晚安','熟人玩笑'];
export const stickerScenes = [...legacyScenes,'吃喝','问候','回应','感谢','陪伴','撒娇','情绪表达','惊讶','疲惫','思考','吐槽','休闲','音乐','节日'];
export const stickerDirections = ['大肥鱼自己','给对方','一起','围观'];
const directions = stickerDirections;
const reserved = new Set([...stickerScenes,...directions,NEVER_RANDOM,'通用']);
const open = '<whalenest-sticker>';
const close = '</whalenest-sticker>';
const displayDirection = direction => direction==='大肥鱼自己'?'自己':direction;
const guidance = '本轮已抽中自动配表情。需调用工具时先调用工具勿因配图跳过，回复含通话或作品链接时输出 <whalenest-sticker>跳过</whalenest-sticker>。正文末尾必须另起一行输出一个内部结果，格式为 <whalenest-sticker>场景|话题|表达方向</whalenest-sticker>。从本轮词表选一个场景并原样选词表里最具体的话题词（勿自造拼词），可加补充词。表达方向为自己、给对方、一起或围观，优先选该场景括号内标注的可用方向。根据整句对话及正文语义选择，近义口语可映射到词表。认真倾诉、否定、引用转述或语境不明时输出 <whalenest-sticker>跳过</whalenest-sticker>。禁止为配图调用发送工具或在正文解释。';
const safeTopic = value => typeof value==='string'&&/^[\p{L}\p{N}]{1,8}$/u.test(value);
const normalized = value => value.normalize('NFKC').toLowerCase();
const itemTopics = item => (item.tags??[]).filter(tag=>safeTopic(tag)&&!reserved.has(tag));

function parseDecision(value) {
  if(legacyScenes.includes(value))return value;
  const fields=value?.normalize('NFKC').split('|').map(field=>field.trim());
  if(fields?.length!==3)return null;
  const [scene,terms,rawDirection]=fields;
  const direction=rawDirection==='自己'?'大肥鱼自己':rawDirection;
  const topics=terms.split(/[,，]/).map(term=>term.trim());
  if(!stickerScenes.includes(scene)||!directions.includes(direction)||topics.length>3||
     topics.some(topic=>!safeTopic(topic)||(reserved.has(topic)&&topic!=='通用'))||
     (topics.includes('通用')&&topics.length!==1))return null;
  return {scene,topics:[...new Set(topics.map(normalized))],direction};
}

function relevance(item,decision,{relaxDirection=false}={}) {
  const scene=typeof decision==='string'?decision:decision?.scene;
  if(!stickerScenes.includes(scene)||!item?.tags?.includes(scene))return 0;
  const topics=itemTopics(item);
  if(typeof decision==='string')return legacyScenes.includes(scene)&&!topics.length?1:0;
  if(!directions.includes(decision.direction)||!Array.isArray(decision.topics)||!decision.topics.length)return 0;
  const roles=item.tags.filter(tag=>directions.includes(tag));
  if(!relaxDirection&&roles.length&&!roles.includes(decision.direction))return 0;
  const [primary,...other]=decision.topics;
  if(primary==='通用')return topics.length?0:1;
  const terms=new Set(topics.map(normalized));
  let primaryScore=0;
  if(terms.has(primary)){
    primaryScore=10;
  }else{
    let fuzzyHits=0;
    for(const term of terms){
      if(term.length>=2&&((primary.length>=3&&primary.includes(term))||(primary.length>=2&&term.includes(primary))))fuzzyHits++;
    }
    if(!fuzzyHits)return 0;
    primaryScore=Math.min(fuzzyHits,2);
  }
  return primaryScore+other.filter(term=>terms.has(term)).length*2+Number(roles.length>0);
}
const fallbackScenes = new Set(['熟人玩笑','吃喝','音乐','休闲','晚安','节日','庆祝','问候','感谢']);
const fallbackGuards = /没(?:有)?在|不用|不要|不想|不必|并没|只是.{0,5}(?:提到|引用)|难过|痛苦|去世|崩溃|委屈|生病|抑郁|求助/;
const roleSignals = {
  大肥鱼自己:/我|本鱼|大肥鱼|小鲸鱼/,
  给对方:/祝你|恭喜你|送你|给你|为你|谢谢你/,
  一起:/一起|我们|咱们/,
  围观:/围观|吃瓜|看戏/,
};
function mentioned(topic,text) {
  return text.includes(topic) || (topic==='蹭饭'&&/蹭.{0,3}饭/.test(text));
}

function fallbackDecision(items,incoming,reply) {
  if(!incoming||!reply||fallbackGuards.test(incoming)||fallbackGuards.test(reply))return null;
  incoming=normalized(incoming);
  reply=normalized(reply);
  const matches=[];
  for(const item of items){
    if(item.tags?.includes(NEVER_RANDOM))continue;
    const scene=item.tags?.find(tag=>fallbackScenes.has(tag));
    const direction=item.tags?.find(tag=>directions.includes(tag));
    if(!scene||!direction||!roleSignals[direction].test(reply))continue;
    const topics=itemTopics(item).map(normalized);
    const shared=topics.filter(topic=>topic.length>=2&&mentioned(topic,incoming)&&mentioned(topic,reply));
    if(scene==='熟人玩笑'&&topics.includes('蹭饭')&&topics.includes('白饭')&&mentioned('蹭饭',incoming)
      &&/白饭|米饭|一碗/.test(incoming)&&/饭|碗/.test(reply))shared.unshift('蹭饭');
    if(shared.length)matches.push({scene,direction,topics:[...new Set(shared)].slice(0,3)});
  }
  matches.sort((a,b)=>b.topics.length-a.topics.length);
  return matches.length&&matches[0].topics.length!==(matches[1]?.topics.length??0)?matches[0]:null;
}

const noMedia = /(?:别|不要|不用|禁止|无需).{0,8}(?:发|配|加|贴).{0,6}(?:图|表情)|(?:只|仅)(?:用|发|要)?文字|文字回复|打字回复/;
const mediaRequest = /(?:发|给|来|配|贴|画|生成|重发|再发)(?!了).{0,12}(?:表情包?|动图|图片|张图|这张|那张|照片|图(?=$|[。！？，、\s]))|(?:收录|收藏|导入|收为|存为|保存).{0,14}(?:图|表情|收藏)|把.{0,16}(?:图|表情).{0,9}(?:发|收|存)|(?:请|帮我|给我|我要).{0,12}(?:修改|更改|开启|关闭|删除|更新|连接|绑定|记住|提醒|设置)|(?:开启|关闭|修改|更改|调整).{0,12}(?:设置|自动|更新|状态|开关)/;

const callIntent = /打(?:个|一通|通)?(?:语音)?电话|打(?:个)?语音|通个话|通(?:个|一通)?电话|连(?:个)?麦|(?:开|开启|发起)(?:个)?(?:实时|语音)?通话|(?:语音|实时)通话/;
const callNegation = /(?:别|不要|不想|不用|不必|没想|不打算|别再|不要再)[^，。！？\n]{0,4}(?:打(?:个|一通|通)?(?:语音)?电话|打(?:个)?语音|通个话|通(?:个|一通)?电话|连(?:个)?麦|(?:开|开启|发起)(?:个)?(?:实时|语音)?通话|(?:语音|实时)通话)/;
const songIntent = /唱吧|唱出来|开始唱|直接唱|开始生歌|确认生歌|生歌吧|生成这首歌|生成歌曲|(?:唱|写|作|来)(?!了)(?:一)?(?:首|支)(?:新)?歌|〔(?:旋律|版本):/;
const songNegation = /(?:别|不要|不想|不用|不必|别再|不要再)[^，。！？\n]{0,4}(?:唱|写.{0,2}歌|生.{0,2}歌|生成.{0,4}歌)/;
const hasActiveIntent = (text, intent, negation) =>
  String(text ?? '').split(/[，。！？\n；;,?!]+/).some(clause => intent.test(clause) && !negation.test(clause));

export const requestedSticker = text => !noMedia.test(text) && /(?:发|给|来|贴)(?!了).{0,16}(?:表情|动图)|(?:表情|动图).{0,8}(?:发给|发我|发一)/.test(text);
export const blocksAutomaticSticker = text =>
  noMedia.test(text)
  || mediaRequest.test(text)
  || requestedSticker(text)
  || hasActiveIntent(text, callIntent, callNegation)
  || hasActiveIntent(text, songIntent, songNegation);

// Ordinary content reads can keep this turn's draw. Unknown tools and writes
// retain the existing cancellation behaviour; this is not a permission grant.
const readers = new Set(['recall_memory','lookup_person','chat_impression','companion_experiences',
  'bili_search','bili_watch','bili_explore','bili_scan','bili_subtitle','bili_comments','bili_whoami','bili_status','bili_setup',
  'web_search','web_fetch','read_file','glob','grep','media_status']);
const readActions = {
  companion_stickers:['list','status'],companion_memory:['list','get','status'],
  companion_paintings:['list','read','status'],
  companion_persona:['list','get'],companion_voice:['status','list'],
  companion_expression:['status'],companion_settings:['status'],
  companion_diary:['read','sources','list','publication_preview','publication_permissions','publication_status'],
  companion_songs:['list','inspect','status','draft'],bili_inbox:['status','list','check'],bili_config:['status'],
  str_replace_editor:['view'],
};
function readOnlyCall(call) {
  let args=call.arguments??{};
  try{if(typeof args==='string')args=JSON.parse(args);}catch{return false;}
  if(!args||typeof args!=='object'||Array.isArray(args))return false;
  if(readers.has(call.name))return true;
  if(!Object.hasOwn(readActions,call.name))return false;
  const allowed=readActions[call.name];
  if(call.name==='bili_config'&&args.patch!=null)return false;
  const action=call.name==='str_replace_editor'?args.command:args.action??allowed[0];
  return allowed.includes(action);
}
function failedRead(name,message) {
  if(message.isError===true)return true;
  // Our adapters return structured status; generic file/web content may itself
  // contain {ok:false}, which is data rather than a failed read operation.
  if(!/^(?:bili_|companion_|recall_memory$|lookup_person$|chat_impression$|media_status$)/.test(name))return false;
  return (message.content??[]).some(block=>{
    if(block.type!=='text'||typeof block.text!=='string')return false;
    const text=block.text.trim();if(/^✗(?:\s|$)/.test(text))return true;
    try{const value=JSON.parse(text);return value?.ok===false||value?.isError===true;}catch{return false;}
  });
}

function suffixLength(text, delimiter) {
  for (let n=Math.min(text.length,delimiter.length-1);n>0;n--) {
    if (text.slice(-n).toLowerCase()===delimiter.slice(0,n)) return n;
  }
  return 0;
}

// Keep delimiter prefixes until they can be classified. The frame body stays
// bounded even if the provider omits its terminator.
export function createStickerFrameFilter() {
  let pending='', header=false, body='', overflow=false, trailingWs='', stripped=false;
  const decisions=[];
  const decide=value=>{if(decisions.length<2)decisions.push(value);};
  const emitVisible=part=>{
    if (!part) return '';
    const m=part.match(/^([\s\S]*?)([ \t\r\n]*)$/);
    const core=m[1], ws=m[2];
    if (!core) { trailingWs+=ws; return ''; }
    const out=trailingWs+core;
    trailingWs=ws;
    return out;
  };
  return {
    decisions,
    push(delta) {
      let output='';
      pending+=delta;
      while(pending) {
        const delimiter=header?close:open;
        const at=pending.toLowerCase().indexOf(delimiter);
        const carry=at<0?suffixLength(pending,delimiter):0;
        const part=at<0?pending.slice(0,pending.length-carry):pending.slice(0,at);
        if (header) {
          if (body.length+part.length>80) overflow=true;
          if (!overflow) body+=part;
        } else output+=emitVisible(part);
        if(at<0) { pending=pending.slice(pending.length-carry); break; }
        pending=pending.slice(at+delimiter.length);
        if(header) {
          const value=overflow?'':body.match(/^\s*([^<>\r\n]+?)\s*$/)?.[1];
          decide(parseDecision(value));
          body='';overflow=false;
        } else {
          // Drop blank lines / trailing spaces right before <whalenest-sticker>
          trailingWs='';
          stripped=true;
        }
        header=!header;
      }
      return output;
    },
    finish() {
      if (header || pending.length>=3) decide(null);
      let output='';
      const tail=!header && pending.length<3 ? pending : '';
      if (tail) output+=emitVisible(tail);
      if (trailingWs && !stripped) {
        const cleaned=trailingWs.replace(/[ \t]*[\r\n]+[ \t\r\n]*$/,'');
        if (cleaned) output+=cleaned;
      }
      pending='';header=false;body='';overflow=false;trailingWs='';stripped=false;
      return output;
    },
  };
}

export function createStickerSelection(options,{getConfig,settings,policy,mood,store:guideStore,random=Math.random,now=Date.now}) {
  const active=new Map();
  const enabled=()=> {
    const cfg=settings.project(getConfig(),{paused:policy.status().settings.paused}).stickers;
    return cfg.enabled&&cfg.autoEnabled&&cfg.autoChance>0 ? cfg.autoChance : 0;
  };
  const usageFile = route => join(options.dataDir,'expressions/sticker-usage',hash([route.channel,route.account,route.conversation])+'.json');
  const qqRoute = conversation => ({channel:'qq',account:getConfig().botQQ,conversation});
  function available(item,route) {
    if (!item?.file||basename(item.file)!==item.file||item.tags?.includes(NEVER_RANDOM)) return false;
    if (route.channel==='qq'&&item.market?.emojiId) return true;
    return statSync(stickerPath(item),{throwIfNoEntry:false})?.isFile()===true;
  }
  return {
    prepare(id,turn,texts) {
      active.delete(id);
      if (!texts?.length) return;
      const base=enabled();
      const chance=base&&!texts.some(blocksAutomaticSticker)?Math.min(1,base*Math.max(0,mood().sticker??1)):0;
      const attempt=chance>0&&random()<chance;
      if(active.size>=128)active.delete(active.keys().next().value);
      active.set(id,{turn,attempt,scene:null,calls:new Map(),incoming:attempt?texts.join('\n').slice(-1200):''});
    },
    stop(id) {
      const round=active.get(id);
      if(round){round.attempt=false;round.scene=null;}
    },
    forget(id){ active.delete(id); },
    guide(id) {
      const round=active.get(id);
      if(!round?.attempt)return '';
      const header=round.turn!=null
        ?guidance.replace('本轮已抽中自动配表情。',`本轮已抽中自动配表情（第 ${round.turn} 轮）。`)
        :guidance;
      const items=guideStore?.()?.library().items;
      if(!items)return header;
      const terms=new Map();
      const sceneDirs=new Map();
      for(const item of items){
        if(item.tags?.includes(NEVER_RANDOM))continue;
        const topics=itemTopics(item);
        const roles=(item.tags??[]).filter(tag=>directions.includes(tag));
        for(const scene of item.tags??[]){
          if(!stickerScenes.includes(scene))continue;
          if(!terms.has(scene))terms.set(scene,new Set());
          if(!sceneDirs.has(scene))sceneDirs.set(scene,new Set());
          const sceneTerms=terms.get(scene);
          for(const topic of topics.length?topics:['通用'])if(sceneTerms.size<48)sceneTerms.add(topic);
          const dirSet=sceneDirs.get(scene);
          for(const role of roles)dirSet.add(role);
        }
      }
      const vocabulary=[...terms].map(([scene,topics])=>{
        const dirSet=sceneDirs.get(scene);
        const availableDirs=directions.filter(dir=>dirSet?.has(dir)).map(displayDirection);
        const dirSuffix=availableDirs.length?'（方向：'+availableDirs.join('/')+'）':'';
        return scene+'：'+[...topics].join('、')+dirSuffix;
      }).join('\n');
      return header+'\n'+(vocabulary||'图库没有可用场景，请跳过。');
    },
    scene(id,turn) {
      const round=active.get(id);
      return round?.turn===turn ? round.scene : null;
    },
    async *stream(request,next) {
      const round=active.get(String(request.sessionId));
      if(!round||request.purpose) { yield* next(); return; }
      for(const message of request.messages??[]){
        const name=message.role==='tool'&&round.calls.get(String(message.toolCallId));
        if(name&&failedRead(name,message))round.attempt=false;
      }
      const blocks=new Map(),pendingCalls=new Set();
      round.scene=null;
      for await(const chunk of next()) {
        if(chunk.type==='tool-call-delta'||chunk.type==='block-start'&&chunk.blockType==='tool-call')pendingCalls.add(chunk.index);
        if(chunk.type==='block-end'&&chunk.block.type==='tool-call'){
          pendingCalls.delete(chunk.index);
          if(readOnlyCall(chunk.block))round.calls.set(String(chunk.block.id),chunk.block.name);
          else round.attempt=false;
        }
        if (chunk.type==='text-delta') {
          if(!blocks.has(chunk.index))blocks.set(chunk.index,{filter:createStickerFrameFilter(),text:''});
          const block=blocks.get(chunk.index),text=block.filter.push(chunk.text);
          block.text=(block.text+text).slice(-1500);
          if (text) yield {...chunk,text};
        } else if(chunk.type==='block-end'&&chunk.block.type==='text') {
          const filter=createStickerFrameFilter();
          const text=filter.push(chunk.block.text)+filter.finish();
          blocks.set(chunk.index,{closed:true,filter,text:text.slice(-1500)});
          yield {...chunk,block:{...chunk.block,text}};
        } else if(chunk.type==='finish') {
          if(pendingCalls.size)round.attempt=false;
          const decisions=[],reply=[];
          for(const [index,block] of blocks) {
            if(!block.closed) {
              const text=block.filter.finish();
              if(text) yield {type:'text-delta',index,text};
              block.text+=text;
            }
            reply.push(block.text);
            decisions.push(...block.filter.decisions);
          }
          if(round.attempt&&chunk.reason.kind==='stop'){
            if(decisions.length===1)round.scene=decisions[0];
            else if(!decisions.length&&guideStore)round.scene=fallbackDecision(guideStore()?.library().items??[],round.incoming,reply.join('\n'));
          }
          yield chunk;
        } else yield chunk;
      }
    },
    pick(route,decision,store) {
      if(!enabled()||!decision)return null;
      const used=readState(usageFile(route),{});
      const items=store.library().items;
      const rank=relaxDirection=>items
        .map(item=>({item,score:relevance(item,decision,{relaxDirection})}))
        .filter(({item,score})=>score>0&&available(item,route))
        .sort((a,b)=>b.score-a.score||(used[a.item.md5]??0)-(used[b.item.md5]??0)
          ||String(a.item.md5).localeCompare(String(b.item.md5),'en'));
      const strict=rank(false);
      if(strict.length)return strict[0].item;
      if(typeof decision==='string')return null;
      return rank(true)[0]?.item??null;
    },
    resolvedScene(item,decision) {
      if(!item||!decision||typeof decision!=='object')return decision;
      if(relevance(item,decision)>0)return decision;
      if(relevance(item,decision,{relaxDirection:true})<=0)return decision;
      const role=(item.tags??[]).find(tag=>directions.includes(tag));
      return role?{...decision,direction:role}:decision;
    },
    usable(route,item,decision) {
      return Boolean(enabled()&&relevance(item,decision)>0&&available(item,route));
    },
    record(route,item) {
      try {
        const file=usageFile(route),used=readState(file,{});
        used[item.md5]=now();
        writeState(file,used);
      } catch (error) { console.warn('[whalenest-stickers] usage was not saved: '+error.name); }
    },
    qqRoute,
  };
}
