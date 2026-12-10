import assert from 'node:assert/strict';
import {hash} from './routing.mjs';
import {localClock} from './companion-policy.mjs';
import {activeCall} from './call-state.mjs';
import {realtimeCallUrl} from './chat-liveware.mjs';
import {canInviteCall,parseCallInviteReply,recordNormalContact,registerCallInvite,stripCallInviteMarkers,supersedeCallInviteByText} from './proactive-call.mjs';
import {readOwnerName} from './addressing.mjs';
import originalSpeakUp from './aurabot-speakup.generated.mjs';

const privateCallPortUrlPattern=/https?:\/\/[^\s]*:8897(?:\/[^\s]*)?/gi;
const QQ_ONBOARDING_MARKER='【一次性的接入提示，不是主人发言】';
const QQ_ONBOARDING_GUIDE=`${QQ_ONBOARDING_MARKER}这是连上 QQ 后主人首次在 QQ 私聊找你。本轮正常回复后，按你当前的人格和自然口语顺口交代双端分工并给出建议（大意：QQ 这边连好啦，以后日常我就在 QQ 陪你唠嗑水群，想打实时语音电话或去网页精修歌曲再回 ClawChat 找我，平时主动消息我也默认改发这边行不？）。未回答保持当前设置，以后绝不反复追问；选择平台不自动开启任何功能，严禁输出任何私有链接。主人回答后可用 companion_settings 更新 proactivePlatform。`;

/** Original topic/timing strategy with shared state and two dispatch adapters. */
export function createSpeakUpAdapter(ctx,options,{policy,getConfig,getNative,dispatch,contactPrompt=p=>p,prepareContactPrompt=null,contactText=t=>t,onContactConfirmed=null,lifeEvents=null,now=Date.now,random=Math.random}) {
  const sending=new Set(),flights=new Set();let stopped=false,syntheticInputSeq=0;
  const ownerChat=()=>`private:${getConfig().ownerQQ}`;
  function track(promise){flights.add(promise);promise.finally(()=>flights.delete(promise)).catch(()=>{});return promise;}
  function projectedConfig(){
    const cfg=getConfig(),s=policy.status().settings;
    const minIntervalMinutes=Math.max(0,s.cooldownMinutes);
    const maxIntervalMinutes=minIntervalMinutes===0?0:Math.max(minIntervalMinutes,Math.min(minIntervalMinutes*2,minIntervalMinutes+60));
    return {...cfg,ownerName:readOwnerName(getConfig)||'对方',enabled:true,speakUp:{...cfg.speakUp,enabled:s.contactEnabled,
      idleMinutes:s.idleMinutes,minIntervalMinutes,maxIntervalMinutes,awakeFrom:s.awakeFrom,awakeTo:s.awakeTo,maxPerDay:s.maxProactivePerDay,nudge:false,allow:[]}};
  }
  async function dispatchContact(job){
    if(stopped)return false;
    if(job.route.channel==='clawchat')return dispatch?.(job)??false;
    const native=getNative();
    if(native.hub.backgroundBusy(ownerChat()))return false;
    const inputId='whalenest-contact-input-'+hash(job.id);
    const ownerName=readOwnerName(getConfig);
    await native.hub.pushToSession({chatId:ownerChat(),kind:'private',userId:getConfig().ownerQQ,nickname:ownerName||'对方'},
      [{type:'text',text:job.prompt}],'',{backgroundJob:{id:job.id,inputId}});
    return true;
  }
  function prologueEchoContextText(ownerName){
    const clean=typeof ownerName==='string'?ownerName.trim():'';
    return clean
      ?`【初遇搬家轻回响，仅作自然背景，不要刻意播报】这是你搬进新地方后的第一次主动找对方，可以自然带一点刚安家落户的熟悉感，顺口带上定好的称呼「${clean}」或初遇聊过的小事，保持轻松随意。`
      :'【初遇搬家轻回响，仅作自然背景，不要刻意播报】这是你搬进新地方后的第一次主动找对方，可以自然带一点刚安家落户的熟悉感，自然称呼对方「你」，顺口提一句初遇聊过的小事，保持轻松随意。';
  }
  async function queue(content){
    const raw=content.filter(b=>b.type==='text').map(b=>b.text).join('\n');
    const prepared=prepareContactPrompt?prepareContactPrompt(raw):{prompt:contactPrompt(raw),cueEventId:null};
    const withEcho=Boolean(policy.shouldInjectPrologueEcho?.());
    const prompt=withEcho?`${prepared.prompt}\n${prologueEchoContextText(readOwnerName(getConfig))}`:prepared.prompt;
    const job=policy.queueContact(prompt,{cueEventId:prepared.cueEventId,prologueEcho:withEcho});
    return policy.dispatchJob(job.id,dispatchContact);
  }
  async function queueSilentIcebreak(){
    const ownerName=readOwnerName(getConfig);
    const who=ownerName?`「${ownerName}」`:'对方';
    const addressRule=ownerName
      ?`沿用你当前的人格和已约定称呼「${ownerName}」`
      :'沿用你当前的人格，自然称呼对方为「你」，不要使用平台昵称或未约定的生硬敬称';
    const prompt=`【系统提醒，不是${who}说的话】这是你与${who}首次相识后的一次温和破冰（对方绑定后一直还没发过消息）。${addressRule}，发 1–2 句轻松、自然、没有压迫感的问候（比如顺口关心对方是不是在忙、有空随时来找你唠嗑），给对方留足轻松回话的台阶。严禁催促、严禁列功能清单或推销、严禁发起通话邀约或输出链接。`;
    const job=policy.queueSilentIcebreak(prompt);
    return policy.dispatchJob(job.id,dispatchContact);
  }
  function wrapModule(){return {...originalSpeakUp,setup(api){
    let wrappedTick;
    const speakUp=originalSpeakUp.setup({...api,config:projectedConfig,
      every:(interval,_fn,label)=>api.every(interval,()=>wrappedTick(),label),
      speakUpPorts:{now,random,loadState:policy.contactState,saveState:policy.saveContact,
        clockParts:()=>{const c=localClock(now());return {date:c.date,hour:Math.floor(c.minutes/60)};},
        beforeTick:()=>stopped?'closed':policy.contactReason()},
      core:{...api.core,hub:{get lastOwnerChatAt(){return policy.status().lastOwnerAt;},
        get lastBotToOwner(){return {at:policy.status().lastAutomaticAt,text:''};},
        pushToSession:(_chat,content)=>track(queue(content))}},
    });
    wrappedTick=async()=>{
      if(stopped)return;
      const cfg=getConfig();
      if(cfg.ext?.purpose?.enabled!==true&&!api.core?.mutes?.muted?.(ownerChat())&&policy.silentIcebreakReason?.()===null){
        await track(queueSilentIcebreak());
        return;
      }
      return speakUp.tick();
    };
    return {...speakUp,tick:wrappedTick};
  }};}
  function sanitizeQQContactText(text){
    let out=stripCallInviteMarkers(text);
    const callUrl=realtimeCallUrl(options,options.clawchat?.route);
    if(callUrl&&out.includes(callUrl))out=out.replaceAll(callUrl,'');
    out=out.replace(privateCallPortUrlPattern,'');
    return out.replace(/[ \t]{2,}/g,' ').replace(/[ \t]+\n/g,'\n').replace(/\n{3,}/g,'\n\n').trim();
  }
  async function sendPrepared(job,send){
    if(stopped||job.state!=='awaiting-delivery'||job.deliveryHeld||sending.has(job.id))return;
    sending.add(job.id);
    try{await send();}catch(error){if(policy.getJob(job.id).deliveryHeld)policy.nativeReceipt(job.id,{error:true});throw error;}
    finally{
      const updated=policy.nativeReceipt(job.id,{done:true});
      if(updated?.state==='confirmed'){
        const at=now();
        if(updated.callInvite&&!activeCall(options)&&canInviteCall(options,{now:at,route:updated.route,enabled:policy.status().settings.callInviteEnabled!==false})){
          registerCallInvite(options,{
            jobId:updated.callInvite.jobId??updated.id,
            memo:updated.callInvite.memo,
            message:updated.callInvite.message??updated.reply,
            sourceChannel:updated.callInvite.sourceChannel??'qq',
            now:at,
          });
        }else if(!updated.callInvite){
          recordNormalContact(options,{now:at});
        }
        if(updated.cueEventId)onContactConfirmed?.(updated);
      }
      sending.delete(job.id);
    }
  }
  const background={
    admit({jobId,sessionId,inputId,chat}){
      const job=policy.getJob(jobId);assert.ok(job?.kind==='contact'&&job.route.channel==='qq'&&chat.chatId===ownerChat(),'Unverified QQ background route');
      policy.accept(jobId,String(sessionId),String(inputId));
    },
    jobForSession:session=>{const job=policy.nativeJob(session);return job?.kind==='contact'?job:null;},
    completeTurn({jobId,session,text,completed,send}){return track((async()=>{
      const job=policy.getJob(jobId);assert.equal(job?.sessionId,String(session.id),'QQ completion identity mismatch');
      assert.ok(await ctx.sessions.flush(session),'QQ background completion must be durable');
      const parsed=parseCallInviteReply(text);
      const deduped=contactText(text,{excludeJobId:job.id});
      const cleaned=deduped==='[沉默]'||deduped==='[SKIP]'?deduped:sanitizeQQContactText(deduped);
      const canCrossInvite=Boolean(
        completed&&parsed.invited&&job.onboarding!=='silent-icebreak'&&job.route?.channel==='qq'
        &&cleaned&&cleaned!=='[SKIP]'&&cleaned!=='[沉默]'
        &&canInviteCall(options,{now:now(),route:job.route,enabled:policy.status().settings.callInviteEnabled!==false})
      );
      const callInvite=canCrossInvite?{jobId:job.id,memo:parsed.memo,message:cleaned,sourceChannel:'qq'}:undefined;
      const finished=policy.finish([job.inputId],{text:cleaned,completed,callInvite});
      await sendPrepared(finished,()=>send(finished.reply));
    })());},
    beforeSend(jobId,{chatId}){
      const job=policy.getJob(jobId);
      assert.ok(job?.kind==='contact'&&chatId===ownerChat()&&sending.has(jobId),'Unverified QQ background sender');
      if(job.nativeUncertain)return 'held';
      const blocked=policy.delivery(jobId,{begin:!job.deliveryHeld,continuing:!!job.deliveryHeld});
      if(!blocked)policy.nativeReceipt(jobId,{attempt:true});
      else if(job.deliveryHeld)policy.nativeReceipt(jobId,{incomplete:true});
      return blocked;
    },
    sent(jobId,result){policy.nativeReceipt(jobId,result?.message_id!==undefined?{messageId:result.message_id}:{error:true});},
    sendError(jobId){policy.nativeReceipt(jobId,{error:true});},
    ownerInput(msg){
      if(msg.kind!=='private'||String(msg.userId)!==getConfig().ownerQQ)return;
      const owner=options.owners.find(o=>o.channel==='qq'&&o.sender===String(msg.userId)&&o.account===getConfig().botQQ);
      const text=String(msg.text??'');
      const inputId=msg.id&&msg.id!=='0'?msg.id:`qq-synthetic-${now()}-${++syntheticInputSeq}`;
      if(owner){
        const accepted=policy.input(text,{id:inputId,route:{...owner,kind:'private',conversation:owner.sender}});
        if(accepted!==false&&text.trim()&&!text.includes('运维自测')){
          supersedeCallInviteByText(options,{now:now(),lifeEvents,channel:'qq'});
        }
      }
    },
    ownerGuide({text}){
      if(String(text??'').includes('运维自测'))return '';
      const pending=policy.qqOnboardingPending?.();
      if(!pending){
        if(!policy.status().qqOnboarding&&policy.qqPlatformChosen?.()){
          policy.skipQQOnboarding?.('proactive-platform-qq');
        }
        return '';
      }
      return QQ_ONBOARDING_GUIDE;
    },
    completeOwnerGuide(session,event){
      if(event?.type!=='turn/end'||event.data?.reason?.kind!=='completed')return false;
      if(!policy.qqOnboardingPending?.())return false;
      const native=getNative?.();
      const chatId=native?.hub?.chatOfSession?.(String(session?.id??''));
      if(chatId!==ownerChat())return false;
      if(!session||typeof session.eventAt!=='function'||!Number.isInteger(session.seq))return false;
      const events=[];
      for(let n=session.seq;n>=0;n--){
        const e=session.eventAt(n);
        if(!e)continue;
        events.unshift(e);
        if(e.type==='turn/start')break;
      }
      const hasGuide=events.some(e=>{
        if(e.type!=='user/message')return false;
        const msg=e.data?.message??e.data;
        const src=msg?.source;
        if(src?.kind!=='aurabot'||src.taskId||src.speaker?.role!=='owner')return false;
        const content=Array.isArray(msg?.content)?msg.content:[];
        return content.some(b=>b?.type==='text'&&typeof b.text==='string'&&b.text.includes(QQ_ONBOARDING_MARKER));
      });
      if(!hasGuide)return false;
      const finalReply=events.findLast(e=>{
        if(e.type!=='assistant/message'||e.data?.interrupted)return false;
        const msg=e.data?.message??e.data;
        const content=Array.isArray(msg?.content)?msg.content:[];
        if(content.some(b=>b&&(b.type==='tool-call'||b.type==='tool_use')))return false;
        return content.some(b=>b?.type==='text'&&typeof b.text==='string'&&b.text.trim().length>0);
      });
      if(!finalReply)return false;
      return Boolean(policy.completeQQOnboarding?.());
    },
  };
  const offSessionEvent=ctx?.on?.('session/event',(session,event)=>{background.completeOwnerGuide(session,event);});
  async function resume(){
    if(stopped)return;
    for(const job of policy.pendingContacts()){
      if(['queued','deferred'].includes(job.state))return policy.dispatchJob(job.id,dispatchContact);
      if(job.state==='awaiting-delivery'&&job.route.channel==='qq'&&!job.deliveryHeld)
        return track(sendPrepared(job,()=>getNative().hub.deliver(ownerChat(),sanitizeQQContactText(job.reply),{own:true,backgroundJob:job.id})));
    }
  }
  return {wrapModule,background,resume,async dispose(){stopped=true;offSessionEvent?.();await Promise.allSettled([...flights]);}};
}
