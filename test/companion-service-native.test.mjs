import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFile,readFile,readdir,rm,access} from 'node:fs/promises';
import {join} from 'node:path';
import {bridgeDirectory,bootBridge} from './bridge-helper.mjs';

async function fixture(t,{limit=0,media=false,speech=false}={}){
 const dir=await bridgeDirectory();dir.biliFixture=true;dir.options.activities={enabled:true,automatic:false,maxDailyBackgroundModelCalls:limit};dir.options.clawchat.delivery.mediaEnabled=media;
 if(speech)dir.options.speech={enabled:true,ttsModel:'fixture-tts',providerConfigPath:'/must-not-read-speech-provider.json'};
 await writeFile(dir.configPath,JSON.stringify(dir.options));let bridge=await bootBridge(dir);
 t.after(async()=>{await bridge.close();await rm(dir.root,{recursive:true,force:true});});
 const sessionId='companion-service';await bridge.request('create',{sessionId,cwd:dir.root,whalenestChatId:'dm-alice',model:dir.options.model});
 return {dir,sessionId,get bridge(){return bridge;},async restart(){await bridge.close();bridge=await bootBridge(dir);await bridge.request('resume',{sessionId,whalenestChatId:'dm-alice'});}};
}
test('original compose uses only activity sources in its own native Session, skips empty days and generates once across restart',{timeout:90000},async t=>{
 const dir=await bridgeDirectory();dir.biliFixture=true;dir.options.activities={enabled:true,automatic:false,maxDailyBackgroundModelCalls:0};await writeFile(dir.configPath,JSON.stringify(dir.options));let bridge=await bootBridge(dir);
 t.after(async()=>{await bridge.close();await rm(dir.root,{recursive:true,force:true});});const sessionId='diary-source-native';await bridge.request('create',{sessionId,cwd:dir.root,whalenestChatId:'dm-alice',model:dir.options.model});
 const traces=async()=>(await readFile(join(dir.root,'trace.jsonl'),'utf8')).trim().split('\n').map(JSON.parse),compositions=rows=>rows.filter(r=>r.messages.some(m=>m.role==='user'&&JSON.stringify(m.content).includes('【私人活动日记】')));
 await bridge.turn(sessionId,'chat','PRIVATE_CHAT_SOURCE_CANARY');await bridge.turn(sessionId,'private-memory','FOUNDATION_TOOL '+JSON.stringify({name:'remember',args:{text:'主人喜欢 PRIVATE_MEMORY_SOURCE_CANARY'}}));
 assert.equal((await bridge.control('legacyDiaryWrite')).state,'legacy-disabled');
 await bridge.turn(sessionId,'no-activity','DIARY_WRITE_FIXTURE');assert.equal(compositions(await traces()).length,0);assert.equal((await readdir(join(dir.options.dataDir,'diary'))).length,0);
 await bridge.turn(sessionId,'read-activity','EXPLORE_BILI_FIXTURE');await bridge.turn(sessionId,'compose','DIARY_WRITE_FIXTURE');
 const files=await readdir(join(dir.options.dataDir,'diary'));assert.equal(files.length,1);
 const file=join(dir.options.dataDir,'diary',files[0]),entry=JSON.parse(await readFile(file));assert.equal(entry.reflection,'TEST_DIARY_FEELING');assert.equal(entry.audience,'private-owner');assert.equal(entry.generator,'aurabot-diary-compose');assert.equal(entry.sources.length,1);assert.match(entry.body,/TEST_DIARY_FEELING/);
 let generated=compositions(await traces());assert.equal(generated.length,1);assert.equal((generated[0].tools??[]).length,0);assert.ok(!JSON.stringify(generated[0]).includes('PRIVATE_MEMORY_SOURCE_CANARY'));assert.ok(!JSON.stringify(generated[0]).includes('PRIVATE_CHAT_SOURCE_CANARY'));
 const prompt=JSON.stringify(generated[0].messages);assert.match(prompt,/鲸鱼生活在海洋/);assert.match(prompt,/公开热评/);
 assert.match(prompt,/评论是评论者观点/);assert.match(prompt,/不拼接固定技术页脚/);assert.match(prompt,/已读片段/);
 await bridge.turn(sessionId,'duplicate','DIARY_WRITE_FIXTURE');assert.equal(compositions(await traces()).length,1);
 assert.equal((await bridge.control('companionState')).usage.modelRequests,0);
 await bridge.close();bridge=await bootBridge(dir);await bridge.request('resume',{sessionId,whalenestChatId:'dm-alice'});await bridge.turn(sessionId,'recall','DIARY_READ_FIXTURE');assert.equal(compositions(await traces()).length,1);
 assert.equal(JSON.parse(await readFile(file)).revision,1);assert.equal((await bridge.control('companionState')).usage.modelRequests,0);
 const trace=await traces();assert.ok(JSON.stringify(trace.at(-1).messages).includes('TEST_DIARY_FEELING'));
 assert.equal((await bridge.control('companionState')).dailyModelRequestLimit,0);
});
async function runJob(f){
 const tick=await f.bridge.control('companionTick');assert.ok(tick.jobId,'A native job should be queued');
 const state=await f.bridge.wait(async()=>{const state=await f.bridge.control('companionState'),job=state.jobs.find(j=>j.id===tick.jobId);return ['confirmed','failed','suppressed'].includes(job?.state)?state:null;});
 const job=state.jobs.find(j=>j.id===tick.jobId);return {state,job};
}
test('native background browse and diary share one budget and delivery policy; restarting preserves paused state',{timeout:90000},async t=>{
 const f=await fixture(t,{limit:6});await f.bridge.control('companionConfigure',{automatic:true,awakeFrom:0,awakeTo:24,idleMinutes:0,cooldownMinutes:0,diaryHour:0,interests:['鲸鱼']});
 const first=await runJob(f);assert.equal(first.job.kind,'browse');assert.equal(first.job.state,'confirmed',JSON.stringify(first));assert.equal(first.state.usage.modelRequests,2);
 const second=await runJob(f);assert.equal(second.job.kind,'diary');assert.equal(second.job.state,'confirmed');assert.equal(second.state.usage.modelRequests,3);assert.equal(second.state.usage.automaticMessages,2);
 const lines=(await readFile(join(f.dir.root,'delivered.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);assert.equal(lines.length,2);assert.equal(new Set(lines.map(line=>line.id)).size,2);
 await f.bridge.control('companionConfigure',{paused:true});await f.restart();const restored=await f.bridge.control('companionState');assert.equal(restored.settings.paused,true);assert.equal(restored.usage.modelRequests,3);assert.equal((await f.bridge.control('companionTick')).reason,'paused');
 assert.equal((await readFile(join(f.dir.root,'delivered.jsonl'),'utf8')).trim().split('\n').length,2);
});
for(const [marker,expected] of [['MEDIA_ESCAPE','后台陪伴任务仅能读取活动资料'],['VOICE_ESCAPE','后台陪伴任务仅能读取活动资料'],['BILI_ACCOUNT_ESCAPE','后台陪伴任务仅能读取活动资料'],['DIARY_PUBLISH_ESCAPE','后台任务不能发布或删除平台动态']])test('background native tool bypass is rejected: '+marker,{timeout:90000},async t=>{
 const f=await fixture(t,{limit:4,media:true,speech:marker==='VOICE_ESCAPE'});await f.bridge.control('companionConfigure',{automatic:true,awakeFrom:0,awakeTo:24,idleMinutes:0,cooldownMinutes:0,interests:[marker]});
 const result=await runJob(f);assert.equal(result.job.state,'suppressed');assert.equal(result.state.usage.modelRequests,2);assert.equal(result.state.usage.automaticMessages,0);
 await assert.rejects(access(join(f.dir.root,'delivered.jsonl')),{code:'ENOENT'});
 const trace=(await readFile(join(f.dir.root,'trace.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);const turns=trace.filter(r=>JSON.stringify(r.messages).includes('【刷 B 站，不是聊天'));assert.ok(turns.length>=2);assert.ok(turns.every(r=>!(r.tools??[]).some(t=>['send_media','send_voice','bili_login_start','companion_diary'].includes(t.name))));
});
