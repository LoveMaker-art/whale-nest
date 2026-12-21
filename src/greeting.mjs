import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync,renameSync,rmSync,statSync,mkdirSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {readState,writeState} from './state.mjs';
import {startupStatus} from './startup-state.mjs';
import {parsePersona} from '../vendor/aurabot/src/persona/personas.js';
import {originalPersonaId,isLegacyDefaultPersonaBody,defaultWhaleGirlPersona} from './default-persona.mjs';

const sha=value=>createHash('sha256').update(value).digest('hex');
const instruction=readFileSync(new URL('./assets/greeting.md',import.meta.url),'utf8');
// Exact instruction versions shipped previously, including the former invitation and strict no-follow-up greeting.
const managedInstructions=new Set([sha(instruction),
  '882f454b40f5571d948108090c66a0f5c9a74376e930b29d89f91d43e6b24467',
  '4d0873ec5bacd7202d88f7f36ed8e1cdf61f733be92b42af1b3d24cacf63a7a2',
  '93e326fd10857da55fd53428bc67c687259788fb64ec941e13d2ec0a01cd94e2',
  '2363f6c510316445caba2a9850fdbd1edaf7bebbd4cea0116130e822bde0bdb0']);
// Exact, observed platform-generated input from a clean ClawNest clone. Unknown
// inputs and user edits retain custom ownership; no platform internals are read.
const factoryGreeting='8a3d888bc7d163abf47f04fdedb308a2a7d189945aeb30d0d0c0067c40bf9a57';
const isFactoryGreeting=value=>typeof value==='string'&&sha(value)===factoryGreeting;
const OFFICIAL_GREETING_MARKER='<!-- whalenest: current persona for the official first greeting -->';

export function isOfficialFirstGreeting(text,options=null){
  if(typeof text!=='string'||!text.trim())return false;
  const trimmedStart=text.trimStart();
  if(trimmedStart.startsWith(OFFICIAL_GREETING_MARKER))return true;
  const trimmed=text.trim();
  const candidates=new Set([text,trimmedStart,trimmed,trimmed+'\n']);
  for(const candidate of candidates){
    if(!candidate)continue;
    if(isFactoryGreeting(candidate)||managedInstructions.has(sha(candidate)))return true;
  }
  if(options?.dataDir){
    try{
      const record=readState(join(options.dataDir,'greeting-input.json'),null);
      const digests=[record?.sha256,record?.pendingSha256].filter(h=>typeof h==='string'&&h.length>0);
      if(digests.length){
        for(const candidate of candidates){
          if(candidate&&digests.includes(sha(candidate)))return true;
        }
      }
    }catch{}
  }
  return false;
}

export function currentGreetingPersona(options){
  const config=readState(join(options.dataDir,'aurabot/config.json'),null);
  const id=config?.persona?.current??readState(join(options.dataDir,'persona-state.json'),null)?.currentId??originalPersonaId;
  assert.match(id,/^[a-zA-Z0-9_-]{1,40}$/);
  const path=join(options.dataDir,'aurabot/personas',id+'.md');
  if(existsSync(path)){
    const card=parsePersona(id,readFileSync(path,'utf8'));
    if(id!==originalPersonaId||!isLegacyDefaultPersonaBody(card.body))return card;
  } else {
    assert.equal(id,originalPersonaId,'Selected greeting persona is missing');
  }
  return defaultWhaleGirlPersona();
}

/** The official runtime remains the only greeting sender. We manage its input
 * before it starts, preserving independently authored greeting files. */
export function syncGreeting(options,persona=currentGreetingPersona(options),{hold=!startupStatus(options).avatarReady}={}){
  assert.ok(persona?.body?.trim(),'Greeting requires the complete current persona');
  const path=join(options.cwd??options.dataDir,'clawchat/greeting.md'),recordFile=join(options.dataDir,'greeting-input.json');
  const before=existsSync(path)?readFileSync(path,'utf8'):null,record=readState(recordFile,null);
  const ownerName=readState(join(options.dataDir,'aurabot/config.json'),null)?.ownerName;
  const personaInput='<!-- whalenest: current persona for the official first greeting -->\n'
    +'以下是我当前的人格，首次见面时也沿用同一个身份、关系和说话方式。\n\n'
    +persona.body.trim()+'\n\n---\n\n';
  const ownerSuffix=typeof ownerName==='string'&&ownerName.trim()
    ?'\n主人已设置的称呼：“'+ownerName.trim()+'”。首次问候沿用这一称呼。\n'
    :typeof ownerName==='string'
      ?'\n当前尚未约定专属称呼，首次问候自然称呼对方“你”，不要使用未约定的生硬敬称或平台昵称。\n'
      :'';
  let contents=personaInput+instruction+ownerSuffix;
  const managed=contents;
  const stripOwner=value=>ownerSuffix&&value.endsWith(ownerSuffix)?value.slice(0,-ownerSuffix.length):value;
  // Without an ownership record, only exact shipped instructions and the exact
  // current persona envelope prove management. A marker or similar prose cannot.
  const isManaged=value=>typeof value==='string'&&(value===managed||isFactoryGreeting(value)
    ||managedInstructions.has(sha(value))
    ||value.startsWith(personaInput)&&managedInstructions.has(sha(stripOwner(value.slice(personaInput.length)))));
  const heldCustom=isManaged(record?.heldCustom)?undefined:record?.heldCustom;
  if(heldCustom!==undefined)contents=heldCustom;
  const custom=before!==null&&!isManaged(before)
    &&(!record||record.instanceId!==options.instanceId||![record.sha256,record.pendingSha256].includes(sha(before)));
  if(custom&&(!hold||heldCustom!==undefined))return {state:'conflict',reason:'custom-greeting-preserved'};
  const preserve=heldCustom??(hold&&custom?before:undefined);
  if(hold)contents=''; // Official runtime does not generate/send an empty greeting input.
  const extra=preserve!==undefined?{heldCustom:preserve}:{};
  const digest=sha(contents);
  if(before===contents){
    writeState(recordFile,{schema:1,instanceId:options.instanceId,sha256:digest,...extra});
    return {state:hold?'held':'current',sha256:digest};
  }
  // Reserve the new digest first. If replacement is interrupted, either the old
  // digest or this exact pending digest is accepted on the next preparation.
  writeState(recordFile,{schema:1,instanceId:options.instanceId,sha256:before===null?null:sha(before),pendingSha256:digest,...extra});
  const temporary=path+'.'+randomUUID()+'.tmp';
  try{
    mkdirSync(dirname(path),{recursive:true,mode:0o700});
    writeFileSync(temporary,contents,{flag:'wx',mode:before===null?0o600:statSync(path).mode&0o777});
    assert.equal(existsSync(path)?readFileSync(path,'utf8'):null,before,'Greeting changed during preparation');
    renameSync(temporary,path);
  }finally{rmSync(temporary,{force:true});}
  writeState(recordFile,{schema:1,instanceId:options.instanceId,sha256:digest,...extra});
  return {state:hold?'held':'updated',sha256:digest};
}

/** Completion follows the input actually written, rather than a second readiness
 * read that can race with Core preparation immediately after holding the file. */
export async function refreshFirstGreeting(options,welcome,{sync=syncGreeting}={}){
  if(welcome&&!welcome.done())await welcome.tick();
  const result=sync(options);
  return {...result,pending:result.state==='held'||Boolean(welcome&&!welcome.done())};
}
