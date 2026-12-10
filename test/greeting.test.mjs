import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {syncGreeting,currentGreetingPersona,refreshFirstGreeting} from '../src/greeting.mjs';
import {inspectGreetingTemplate} from '../src/staging-preflight.mjs';
import {writeState} from '../src/state.mjs';

test('the default first greeting input locks pure Chinese, sets the waking-up hook, and has zero hardcoded 主人 or 大肥鱼',t=>{
 const root=mkdtempSync(join(tmpdir(),'whalenest-greeting-only-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const options={instanceId:'greeting-only',dataDir:root,cwd:root};
 const persona=currentGreetingPersona(options);
 assert.equal(syncGreeting(options).state,'updated');
 const input=readFileSync(join(root,'clawchat/greeting.md'),'utf8');
 assert.ok(input.includes(persona.body),'The complete original persona reaches the official input');
 assert.equal(input.includes('主人'),false,'Fresh default greeting must not contain hardcoded 主人');
 assert.equal(input.includes('大肥鱼'),false,'Fresh default greeting must not contain 大肥鱼');
 const guidance=input.split('\n\n---\n\n').at(-1);
 assert.match(guidance,/无视客户端或系统界面语言.*自然中文/);
 assert.match(guidance,/顺着信号游进/);
 assert.match(guidance,/不以平台昵称替换/);
 assert.match(guidance,/只输出简短问候/);
 assert.match(guidance,/不介绍ClawChat或ClawNest/);
 assert.match(guidance,/不列功能/);
 assert.match(guidance,/不作能力邀约/);
 assert.match(guidance,/轻松好接话的日常轻互动/);
 assert.doesNotMatch(guidance,/也不追问/);
 assert.equal(inspectGreetingTemplate(guidance,'src/assets/greeting.md').ok,true);
 assert.equal(readFileSync(new URL('../src/assets/greeting.md',import.meta.url),'utf8'),
  readFileSync(new URL('../deploy/clawchat/greeting.md',import.meta.url),'utf8'));
});

test('first greeting follows the current persona and the existing owner address setting',t=>{
 const root=mkdtempSync(join(tmpdir(),'whalenest-greeting-address-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const options={instanceId:'address',dataDir:root,cwd:root};
 mkdirSync(join(root,'aurabot/personas'),{recursive:true});
 const config={persona:{current:'blue'},ownerName:'船长'};
 writeState(join(root,'aurabot/config.json'),config);
 const body='我是蓝鲸，不是默认鲸鱼娘。我称你为船长。\nCOMPLETE_BLUE_PERSONA';
 writeFileSync(join(root,'aurabot/personas/blue.md'),'---\nname: 蓝鲸\n---\n\n'+body+'\n');
 assert.equal(syncGreeting(options).state,'updated');
 const path=join(root,'clawchat/greeting.md');
 assert.ok(readFileSync(path,'utf8').includes(body));
 assert.match(readFileSync(path,'utf8'),/主人已设置的称呼：“船长”/);
 writeState(join(root,'aurabot/config.json'),{...config,ownerName:'舰长'});
 assert.equal(syncGreeting(options).state,'updated');
 assert.match(readFileSync(path,'utf8'),/主人已设置的称呼：“舰长”/);
 assert.doesNotMatch(readFileSync(path,'utf8'),/主人已设置的称呼：“船长”/);
 assert.ok(readFileSync(path,'utf8').includes(body),'Address changes never rewrite the persona');
});

test('an exact previous managed input upgrades after its ownership record is lost',async t=>{
 for(const version of ['v1','v2','v3','v4'])for(const form of ['complete','instruction-only'])for(const record of ['missing','reset'])
 await t.test(`${version}/${form}/${record}`,t=>{
 const root=mkdtempSync(join(tmpdir(),'whalenest-greeting-upgrade-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const options={instanceId:'upgrade',dataDir:root,cwd:root};
 const persona={body:'我是鲸鱼娘。主人与我的关系保持原样。\nPERSONA_LAST_PARAGRAPH'};
 const previous=readFileSync(new URL(`./fixtures/whalenest-managed-greeting-${version}.md`,import.meta.url),'utf8');
 const path=join(root,'clawchat/greeting.md');mkdirSync(join(root,'clawchat'));
 writeFileSync(path,form==='complete'?previous:previous.split('\n\n---\n\n').at(-1));
 if(record==='reset')writeState(join(root,'greeting-input.json'),{schema:1,instanceId:'reset',sha256:'reset'});
 assert.equal(syncGreeting(options,persona,{hold:true}).state,'held');
 assert.equal(readFileSync(path,'utf8'),'');
 assert.equal(syncGreeting(options,persona,{hold:false}).state,'updated');
 assert.ok(readFileSync(path,'utf8').includes(persona.body));
 assert.match(readFileSync(path,'utf8'),/只输出简短问候/);
 assert.doesNotMatch(readFileSync(path,'utf8'),/随后用一个简短/);
 assert.equal(syncGreeting(options,persona,{hold:false}).state,'current');
 });
});

test('a previous managed input held for the avatar releases the new greeting guidance',async t=>{
 for(const version of ['v1','v2','v3','v4'])for(const form of ['complete','instruction-only'])await t.test(`${version}/${form}`,t=>{
 const root=mkdtempSync(join(tmpdir(),'whalenest-greeting-held-upgrade-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const options={instanceId:'held-upgrade',dataDir:root,cwd:root};
 const persona={body:'我是鲸鱼娘。主人与我的关系保持原样。\nPERSONA_LAST_PARAGRAPH'};
 const previous=readFileSync(new URL(`./fixtures/whalenest-managed-greeting-${version}.md`,import.meta.url),'utf8');
 const path=join(root,'clawchat/greeting.md');mkdirSync(join(root,'clawchat'));
 writeFileSync(path,'');
 writeState(join(root,'greeting-input.json'),{schema:1,instanceId:options.instanceId,
  sha256:'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  heldCustom:form==='complete'?previous:previous.split('\n\n---\n\n').at(-1)});
 assert.equal(syncGreeting(options,persona,{hold:true}).state,'held');
 assert.equal(readFileSync(path,'utf8'),'');
 assert.equal(syncGreeting(options,persona,{hold:false}).state,'updated');
 assert.match(readFileSync(path,'utf8'),/只输出简短问候/);
 assert.equal(JSON.parse(readFileSync(join(root,'greeting-input.json'))).heldCustom,undefined);
 });
});

test('official first greeting receives the entire selected persona and preserves custom input',t=>{
  const root=mkdtempSync(join(tmpdir(),'whalenest-greeting-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const options={instanceId:'greeting-test',dataDir:root,cwd:root};
  const persona={id:'current',body:'我是鲸鱼娘。主人与我的关系保持原样。\nPERSONA_LAST_PARAGRAPH'};
  const path=join(root,'clawchat/greeting.md');
  mkdirSync(join(root,'clawchat'),{recursive:true});
  writeFileSync(join(root,'greeting.md'),'用户自己保存在根目录的同名文件');
  writeFileSync(path,readFileSync(new URL('../deploy/clawchat/greeting.md',import.meta.url)));
  assert.equal(syncGreeting(options,persona).state,'updated');
  assert.equal(readFileSync(join(root,'greeting.md'),'utf8'),'用户自己保存在根目录的同名文件',
    'Only the official workspace/clawchat/greeting.md input is managed');
  assert.ok(readFileSync(path,'utf8').includes(persona.body));
  assert.match(readFileSync(path,'utf8'),/沿用当前人格，简短、自然地打个招呼，体现自己的个性和说话方式/);
  assert.equal(syncGreeting(options,persona).state,'current');
  const next={...persona,body:'我换了人格。\nCOMPLETE_NEW_PERSONA'};
  assert.equal(syncGreeting(options,next).state,'updated');
  assert.doesNotMatch(readFileSync(path,'utf8'),/PERSONA_LAST_PARAGRAPH/);
  writeFileSync(path,'用户自己写的开场要求');
  assert.equal(syncGreeting(options,persona).state,'conflict');
  assert.equal(readFileSync(path,'utf8'),'用户自己写的开场要求');
});

test('startup reads native persona selection and adopts an interrupted exact managed replacement',t=>{
  const root=mkdtempSync(join(tmpdir(),'whalenest-greeting-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const options={instanceId:'selection',dataDir:root,cwd:root};
  mkdirSync(join(root,'aurabot/personas'),{recursive:true});
  writeState(join(root,'aurabot/config.json'),{persona:{current:'blue'}});
  writeFileSync(join(root,'aurabot/personas/blue.md'),'---\nname: 蓝鲸\n---\n\n我就是蓝鲸。完整人格尾句。\n');
  const persona=currentGreetingPersona(options);assert.equal(persona.id,'blue');
  assert.equal(persona.body,'我就是蓝鲸。完整人格尾句。');
  const result=syncGreeting(options,persona);
  writeState(join(root,'greeting-input.json'),{schema:1,instanceId:'selection',sha256:'old',pendingSha256:result.sha256});
  assert.equal(syncGreeting(options,persona).state,'current');
  assert.equal(syncGreeting(options,{...persona,body:'新内容'}).state,'updated');
});

test('a held official input stays empty across restarts and restores complete persona or custom input',t=>{
 const root=mkdtempSync(join(tmpdir(),'whalenest-greeting-gate-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const o={instanceId:'gate',cwd:root,dataDir:root},persona={body:'完整人格尾句'};
 const path=join(root,'clawchat/greeting.md');
 syncGreeting(o,persona,{hold:true});assert.equal(readFileSync(path,'utf8'),'');
 syncGreeting(o,persona,{hold:true});assert.equal(readFileSync(path,'utf8'),'');
 syncGreeting(o,persona,{hold:false});assert.match(readFileSync(path,'utf8'),/完整人格尾句/);
 writeFileSync(path,'主人自定开场');syncGreeting(o,persona,{hold:true});assert.equal(readFileSync(path,'utf8'),'');
 syncGreeting(o,persona,{hold:true});syncGreeting(o,persona,{hold:false});assert.equal(readFileSync(path,'utf8'),'主人自定开场');
 syncGreeting(o,persona,{hold:true});writeFileSync(path,'暂停期间用户编辑');
 assert.equal(syncGreeting(o,persona,{hold:false}).state,'conflict');assert.equal(readFileSync(path,'utf8'),'暂停期间用户编辑');
});

test('Core becoming ready just after holding the greeting does not cancel the required release tick',async t=>{
 const {refreshFirstGreeting}=await import('../src/greeting.mjs');
 const root=mkdtempSync(join(tmpdir(),'whalenest-greeting-race-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const options={instanceId:'race',dataDir:root,cwd:root},persona={body:'完整的人格仍在这里'};
 let ready=false;
 const first=await refreshFirstGreeting(options,null,{sync:o=>{
  const result=syncGreeting(o,persona,{hold:!ready});
  ready=true; // Core preparation completed between writing and scheduling.
  return result;
 }});
 assert.equal(ready,true);assert.equal(readFileSync(join(root,'clawchat/greeting.md'),'utf8'),'');
 assert.equal(first.pending,true,'The actual held input still needs a release tick');
 const second=await refreshFirstGreeting(options,null,{sync:o=>syncGreeting(o,persona,{hold:!ready})});
 assert.equal(second.pending,false);assert.match(readFileSync(join(root,'clawchat/greeting.md'),'utf8'),/完整的人格仍在这里/);
});

test('clone first greeting replaces the observed platform factory input, including previously held copies',async t=>{
 const factory=readFileSync(new URL('./fixtures/clawchat-factory-greeting.md',import.meta.url),'utf8');
 for(const phase of ['ready','waiting-for-avatar','previously-held','managed-after-state-reset'])await t.test(phase,t=>{
  const root=mkdtempSync(join(tmpdir(),'whalenest-clone-greeting-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const options={instanceId:'fresh-clone',cwd:root,dataDir:root},persona={body:'我是鲸鱼娘。完整人格尾句。'};
  const path=join(root,'clawchat/greeting.md');mkdirSync(join(root,'clawchat'));
  writeFileSync(path,factory);
  if(phase==='previously-held')writeState(join(root,'greeting-input.json'),{
   schema:1,instanceId:options.instanceId,sha256:'8a3d888bc7d163abf47f04fdedb308a2a7d189945aeb30d0d0c0067c40bf9a57',heldCustom:factory,
  });
  if(phase==='managed-after-state-reset'){
   syncGreeting(options,persona,{hold:false});
   rmSync(join(root,'greeting-input.json'));
  }
  if(phase==='waiting-for-avatar'||phase==='managed-after-state-reset'){
   assert.equal(syncGreeting(options,persona,{hold:true}).state,'held');
   assert.equal(readFileSync(path,'utf8'),'');
   assert.equal(syncGreeting(options,persona,{hold:true}).state,'held');
  }
  assert.equal(syncGreeting(options,persona,{hold:false}).state,'updated');
  assert.ok(readFileSync(path,'utf8').includes(persona.body));
  assert.match(readFileSync(path,'utf8'),/沿用当前人格，简短、自然地打个招呼/);
  assert.equal(JSON.parse(readFileSync(join(root,'greeting-input.json'))).heldCustom,undefined);
  assert.equal(syncGreeting(options,persona,{hold:false}).state,'current');
  const next={body:'切换后的当前人格'};
  assert.equal(syncGreeting(options,next,{hold:false}).state,'updated');
  assert.ok(readFileSync(path,'utf8').includes(next.body));
 });
});

test('a user edit to a factory greeting is still independent custom content',t=>{
 const root=mkdtempSync(join(tmpdir(),'whalenest-custom-greeting-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const options={instanceId:'custom-clone',cwd:root,dataDir:root},persona={body:'当前人格'};
 const path=join(root,'clawchat/greeting.md');mkdirSync(join(root,'clawchat'));
 const custom=readFileSync(new URL('./fixtures/clawchat-factory-greeting.md',import.meta.url),'utf8')+'\n主人自己添加的开场要求。\n';
 writeFileSync(path,custom);
 assert.equal(syncGreeting(options,persona,{hold:false}).state,'conflict');
 syncGreeting(options,persona,{hold:true});syncGreeting(options,persona,{hold:true});
 syncGreeting(options,persona,{hold:false});assert.equal(readFileSync(path,'utf8'),custom);
});

test('managed markers and similar wording never authorize replacing user edits',async t=>{
 const previous=readFileSync(new URL('./fixtures/whalenest-managed-greeting-v2.md',import.meta.url),'utf8');
 const edits=[previous+'\n主人新增的开场要求。\n',previous.replace('PERSONA_LAST_PARAGRAPH','主人改过的人格尾句'),
  previous.replace('简短、自然','安静、温柔'),previous.split('\n\n---\n\n').at(-1)+'只说晚安。\n'];
 for(const [index,custom] of edits.entries())await t.test(String(index),t=>{
  const root=mkdtempSync(join(tmpdir(),'whalenest-greeting-custom-edit-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const options={instanceId:'custom-edit',dataDir:root,cwd:root};
  const persona={body:'我是鲸鱼娘。主人与我的关系保持原样。\nPERSONA_LAST_PARAGRAPH'};
  const path=join(root,'clawchat/greeting.md');mkdirSync(join(root,'clawchat'));writeFileSync(path,custom);
  assert.equal(syncGreeting(options,persona,{hold:false}).state,'conflict');
  assert.equal(readFileSync(path,'utf8'),custom);
  writeState(join(root,'greeting-input.json'),{schema:1,instanceId:'reset',sha256:'reset'});
  assert.equal(syncGreeting(options,persona,{hold:true}).state,'held');
  assert.equal(readFileSync(path,'utf8'),'');
  assert.equal(syncGreeting(options,persona,{hold:true}).state,'held');
  assert.equal(syncGreeting(options,persona,{hold:false}).state,'updated');
  assert.equal(readFileSync(path,'utf8'),custom);
  syncGreeting(options,persona,{hold:false});assert.equal(readFileSync(path,'utf8'),custom);
 });
});

test('real avatar readiness releases the managed input while upgrades and restarts preserve official ACKs',async t=>{
 const root=mkdtempSync(join(tmpdir(),'whalenest-greeting-avatar-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const old=process.env.CLAWNEST_INSTANCE_ID;process.env.CLAWNEST_INSTANCE_ID='greeting-avatar-instance';
 t.after(()=>{if(old===undefined)delete process.env.CLAWNEST_INSTANCE_ID;else process.env.CLAWNEST_INSTANCE_ID=old;});
 const identity={account:'account',agent:'agent',owner:'owner',conversation:'original-dm'};
 const options={instanceId:'avatar',dataDir:root,cwd:root,
  clawchat:{firstBinding:true,route:{account:'account',sender:'owner',conversation:'original-dm'}}};
 const put=(name,value)=>writeState(join(root,name+'.json'),value);
 const binding={schema:1,instanceId:'avatar',identity,platformInstanceId:'greeting-avatar-instance',
  greeting:{state:'confirmed',messageId:'original-greeting-message'},avatar:{state:'pending'}};
 put('first-binding',binding);
 put('binding-core',{instanceId:'avatar',identity,platformInstanceId:'greeting-avatar-instance',coreEpoch:'current',state:'prepared',pid:process.pid});
 put('binding-runtime',{identity,coreEpoch:'current',pid:process.pid});
 const path=join(root,'clawchat/greeting.md');mkdirSync(join(root,'clawchat'));
 const receipt=join(root,'clawchat/greeting-receipt.json'),draft=join(root,'clawchat/greeting-draft.json');
 writeFileSync(receipt,'{ "message_id": "platform-original", "status": "delivered" }\n');
 writeFileSync(draft,'{ "text": "原问候草稿", "request_id": "original" }\n');
 const protectedFiles=[receipt,draft],before=protectedFiles.map(file=>readFileSync(file));
 assert.equal((await refreshFirstGreeting(options,null)).pending,true);
 assert.equal(readFileSync(path,'utf8'),'');
 put('first-binding',{...binding,avatar:{state:'confirmed'}});
 const bindingBefore=readFileSync(join(root,'first-binding.json'));
 assert.equal((await refreshFirstGreeting(options,null)).pending,false);
 assert.ok(readFileSync(path,'utf8').includes(currentGreetingPersona(options).body));
 assert.match(readFileSync(path,'utf8'),/只输出简短问候/);
 assert.equal(syncGreeting(options,{body:'切换后完整人格'}).state,'updated');
 for(let restart=0;restart<2;restart++)assert.equal((await refreshFirstGreeting(options,null)).pending,false);
 assert.deepEqual(readFileSync(join(root,'first-binding.json')),bindingBefore);
 protectedFiles.forEach((file,index)=>assert.deepEqual(readFileSync(file),before[index]));
});
