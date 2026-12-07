import test from 'node:test';
import assert from 'node:assert/strict';
import {protectBiliRollback,protectBiliOwnerRollback,protectContactRollback,protectDiaryRollback,protectImageRollback,protectQQSocialRollback,protectSongRollback,protectVoiceRollback} from '../src/runtime-upgrade.mjs';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createCompanionPolicy} from '../src/companion-policy.mjs';
import {hash,routeKey,senderKey,ownerScope} from '../src/routing.mjs';
import {mkdtempSync,rmSync,readdirSync} from 'node:fs';
import {readState,writeState} from '../src/state.mjs';
import {createDiary} from '../src/diary.mjs';
import {createDiaryPublisher} from '../src/diary-publisher.mjs';

for(const previous of ['0.3.0-whalenest.m4.1-dev.19','1.0.0-beta.3','1.0.0-beta.4.dev.1','1.0.0-beta.4.dev.14','1.0.0-beta.4.dev.15','1.0.0']){
test('rolling back to '+previous+' preserves its companion writers and state',()=>{
 const instance={instanceId:'fixture',clawchat:{route:{platform:'clawchat',account:'dsh',sender:'owner',conversation:'dm'}},
  speech:{enabled:true},image:{enabled:true},singing:{enabled:true}};
 const native={voice:{platformVoice:'fixture'},qzoneSocial:{enabled:true},modules:{song:{enabled:true}}};
 const runtime={outbox:{fixture:{state:'pending',biliNoticeId:'notice'}}};
 const policy={schema:2,settings:{automatic:true,contactEnabled:true},jobs:{}};
 const diary={diaries:[{schema:2,scope:'fixture'}],runtime,policy};
 const inbox={notices:{notice:{state:'queued'}}};
 const before=structuredClone({instance,native,runtime,policy,diary,inbox});
 assert.equal(protectBiliRollback(runtime,inbox,previous).disableActivities,false);
 assert.equal(protectBiliOwnerRollback({inbox,runtime,policy},instance,previous).disableBrowse,false);
 assert.equal(protectContactRollback(runtime,policy,instance,previous).disableContact,false);
 assert.equal(protectDiaryRollback(diary,instance,previous).disableDiary,false);
 assert.equal(protectImageRollback(native,instance,previous).disableImages,false);
 assert.equal(protectQQSocialRollback(native,previous).disableAutomaticSocial,false);
 assert.equal(protectSongRollback(native,instance,previous).disableSinging,false);
 assert.equal(protectVoiceRollback(native,instance,previous).disableNativeVoice,false);
 assert.deepEqual({instance,native,runtime,policy,diary,inbox},before);
});
}

test('rollback to an older writer holds new inbox notices and disables adapters it cannot guard',()=>{
 const runtime={outbox:{new:{state:'pending',biliNoticeId:'new-notice',text:'private new message'},confirmed:{state:'confirmed',biliNoticeId:'confirmed-notice',messageId:'ack'},reminder:{state:'pending',source:'schedule'}}},inbox={notices:{new:{state:'queued',text:'private new message'},old:{state:'confirmed'}}};
 const result=protectBiliRollback(runtime,inbox,'0.3.0-whalenest.m3.3');assert.equal(result.disableActivities,true);assert.equal(runtime.outbox.new.state,'uncertain');assert.equal(inbox.notices.new.state,'held');assert.equal(inbox.notices.new.text,'private new message');assert.equal(runtime.outbox.confirmed.state,'confirmed');assert.equal(runtime.outbox.reminder.state,'pending');
 const supported={outbox:{next:{state:'pending',biliNoticeId:'notice'}}};assert.equal(protectBiliRollback(supported,{notices:{}},'0.3.0-whalenest.m3.4').disableActivities,false);assert.equal(supported.outbox.next.state,'pending');
});

test('rollback holds new contacts, preserves new usage and receipts, and permits repeatable forward migration',async t=>{
 const dataDir=await mkdtemp(join(tmpdir(),'whalenest-contact-rollback-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 const route={channel:'clawchat',account:'agent',sender:'owner',kind:'private',conversation:'dm'},options={instanceId:'test',dataDir,owners:[route],clawchat:{route},activities:{maxDailyBackgroundModelCalls:5}};
 const policy={schema:2,scope:ownerScope(options),settings:{automatic:true,contactEnabled:true,proactivePlatform:'clawchat'},contact:{nextAt:1234,sequence:4},days:{'2026-11-16':{modelRequests:3,automaticMessages:1}},jobs:{
  confirmed:{id:'confirmed',kind:'contact',state:'confirmed',nativeReceipts:['ack']},
  unknown:{id:'unknown',kind:'contact',state:'uncertain',deliveryHeld:true,nativeReceipts:['partial-ack']},
  queued:{id:'queued',kind:'contact',state:'queued'},
 },reservations:{r:{state:'uncertain'}},lastOwnerAt:10,lastAutomaticAt:20};
 const runtime={outbox:{i:{id:'i',companionJobId:'queued',state:'pending'},confirmed:{state:'confirmed'}}};
 assert.deepEqual(protectContactRollback(runtime,policy,options,'0.3.0-whalenest.m3.12'),{disableContact:true,held:1});
 assert.equal(policy.scope,hash([options.instanceId,routeKey(route),senderKey(route)]));assert.equal(policy.schema,1);
 assert.equal(policy.jobs.queued.state,'cancelled');assert.equal(policy.jobs.unknown.state,'uncertain');assert.deepEqual(policy.jobs.unknown.nativeReceipts,['partial-ack']);
 assert.equal(policy.jobs.confirmed.state,'confirmed');assert.equal(runtime.outbox.i.state,'uncertain');assert.equal(policy.settings.automatic,false);
 assert.deepEqual(protectContactRollback(runtime,policy,options,'0.3.0-whalenest.m3.12'),{disableContact:false,held:0});
 await writeFile(join(dataDir,'companion-policy.json'),JSON.stringify(policy));
 const next=createCompanionPolicy(options,route,{now:()=>Date.parse('2026-11-16T02:00:00Z')});
 assert.equal(next.status().usage.modelRequests,3);assert.equal(next.status().usage.automaticMessages,1);assert.equal(next.status().contact.nextAt,1234);
 assert.equal(next.getJob('confirmed').nativeReceipts[0],'ack');assert.equal(next.status().settings.contactEnabled,false);
 assert.deepEqual(protectContactRollback({}, {schema:2},options,'0.3.0-whalenest.m3.13'),{disableContact:false,held:0});
});

test('rollback retains new diary text, tombstones, unknown requests and platform receipts while stopping unsupported writers',t=>{
 const dataDir=mkdtempSync(join(tmpdir(),'whalenest-diary-rollback-'));t.after(()=>rmSync(dataDir,{recursive:true,force:true}));
 const route={channel:'clawchat',account:'dsh',sender:'owner',conversation:'dm',kind:'private'},options={instanceId:'fixture',dataDir,owners:[route],clawchat:{route}},scope=ownerScope(options),legacy=hash([options.instanceId,routeKey(route),senderKey(route)]);
 const data={diaries:[{schema:2,scope,date:'2026-11-15',revision:3,state:'completed',text:'保留新正文',requests:{uncertain:{state:'uncertain'}}},{schema:2,scope,date:'2026-11-14',revision:2,state:'deleted'}],
  publications:{schema:2,scope,identityScope:legacy,records:{cc:{id:'cc',scope,platform:'clawchat',date:'2026-11-15',revision:3,state:'confirmed',momentId:123},qq:{id:'qq',scope,platform:'qq',date:'2026-11-15',revision:3,state:'uncertain'}}},
  policy:{settings:{automatic:true,contactEnabled:true},jobs:{d:{id:'d',kind:'diary',engine:'aurabot-diary',state:'awaiting-delivery',inputId:'input'},c:{kind:'contact',state:'confirmed'}}},runtime:{outbox:{d:{state:'pending',companionJobId:'d'},c:{state:'confirmed',messageId:'keep'}}}};
 assert.deepEqual(protectDiaryRollback(data,options,'0.3.0-whalenest.m3.14'),{disableDiary:true,held:1});assert.equal(data.diaries[0].scope,legacy);assert.equal(data.diaries[0].text,'保留新正文');assert.equal(data.diaries[1].state,'deleted');assert.equal(data.diaries[0].requests.uncertain.state,'uncertain');assert.equal(data.publications.records.qq,undefined);assert.equal(data.publications.retainedQQRecords.qq.state,'uncertain');assert.equal(data.policy.settings.contactEnabled,true);assert.equal(data.runtime.outbox.c.messageId,'keep');
 for(const record of data.diaries)writeState(join(dataDir,'diary',record.scope+'-'+record.date+'.json'),record);writeState(join(dataDir,'diary-publications.json'),data.publications);
 const diary=createDiary(options,route,{activities:{list:()=>[]}});assert.equal(diary.read('2026-11-15').message,'保留新正文');assert.equal(diary.read('2026-11-14').state,'deleted');
 const publisher=createDiaryPublisher(options,route,{diary});assert.equal(publisher.qq.check('2026-11-15').state,'uncertain');assert.equal(readState(join(dataDir,'diary-publications.json')).records.cc.momentId,123);
 assert.ok(readdirSync(join(dataDir,'diary')).every(n=>n.startsWith(scope)));assert.deepEqual(protectDiaryRollback(data,options,'0.3.0-whalenest.m3.15'),{disableDiary:false,held:0});
});
