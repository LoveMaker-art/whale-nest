import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {preparePlatformFixture} from './platform-fixture.mjs';
import {ownerScope} from '../src/routing.mjs';
import {createSongClient} from '../src/song-client.mjs';
import {songPlaybackUrl,startSongPlayback} from '../src/song-playback.mjs';

test('an asynchronous public identity lookup leaves health and stored audio available while the page waits',async t=>{
  const root=await mkdtemp(join(tmpdir(),'whalenest-song-identity-'));
  let server,finishIdentity,identityStarted;
  t.after(async()=>{finishIdentity?.(null);await server?.close();await rm(root,{recursive:true,force:true});});
  const route={channel:'clawchat',account:'dsh',sender:'owner',kind:'private',conversation:'dm'};
  const options={instanceId:'async-song-identity',dataDir:root,owners:[route],clawchat:{route},
    singing:{enabled:true,playback:{enabled:true,port:0}}};
  const id='whalenest-song-'+'c'.repeat(64),path=join(root,'media/outgoing/songs',id+'.wav');
  const audio=Buffer.from('stored song audio');
  await mkdir(join(root,'media/outgoing/songs'),{recursive:true});await writeFile(path,audio);
  const client=createSongClient(options);
  client.save({scope:ownerScope(options),requestId:id,state:'saved',parameters:{title:'已有歌曲'},durationMs:1000,
    artifact:{path,mime:'audio/wav',size:audio.length}});
  const started=new Promise(resolve=>{identityStarted=resolve;});
  const identity=new Promise(resolve=>{finishIdentity=resolve;});
  let lookups=0;
  server=await startSongPlayback(options,{client,readAgentId:()=>{lookups++;identityStarted();return identity;}});
  const origin='http://127.0.0.1:'+server.port,headers={'x-clawchat-user-id':'owner'};
  const page=fetch(origin,{headers}).then(response=>response.text());
  await started;
  assert.equal(await (await fetch(origin+'/healthz',{signal:AbortSignal.timeout(2000)})).text(),'ok');
  const stream=await fetch(origin+'/song/'+id+'/stream',{headers,signal:AbortSignal.timeout(2000)});
  assert.equal(stream.status,200);assert.deepEqual(Buffer.from(await stream.arrayBuffer()),audio);
  assert.equal(lookups,1,'Audio and health must not wait for another identity lookup');
  finishIdentity('usr_public_agent');
  assert.match(await page,/"agentId":"usr_public_agent"/);
});

test('private song playback reuses stored audio, reads the original score once, and supports Range and seek',async t=>{
  const root = await mkdtemp(join(tmpdir(),'whalenest-song-page-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const route = {channel:'clawchat',account:'test-binding',sender:'owner',kind:'private',conversation:'direct'};
  const configPath = join(root,'connect.json');
  const options = {instanceId:'song-liveware-test',dataDir:root,owners:[route],clawchat:{route,delivery:{configPath}},
    singing:{enabled:true,providerConfigPath:join(root,'provider.json'),playback:{enabled:true,port:0}}};
  const platform=await preparePlatformFixture({root,options},{userId:'usr_agent',conversationId:'different-chat'});
  await writeFile(options.singing.providerConfigPath,JSON.stringify({models:{providers:{clawling:{apiKey:'fixture',baseUrl:'https://music.invalid/v1'}}}}));
  const id = 'whalenest-song-' + 'b'.repeat(64);
  const dir = join(root,'media/outgoing/songs'), path = join(dir,id+'.wav');
  await mkdir(dir,{recursive:true});
  const audio = Buffer.alloc(1_200_000,77);
  await writeFile(path,audio);
  const score = 'X:1\nM:4/4\nK:C\nC D E F|';
  let reads = 0;
  const client = createSongClient(options,{fetchImpl:async(url,params)=>{
    assert.equal(url,'https://music.invalid/api/jobs/old-job/score.abc');
    assert.equal(params.method,'GET');
    reads++;
    return new Response(score);
  }});
  const server = await startSongPlayback(options,{client});
  t.after(()=>server.close());
  const origin = 'http://127.0.0.1:'+server.port;
  const owner = {'x-clawchat-user-id':route.sender};
  const empty = await fetch(origin,{headers:owner});
  assert.match(empty.headers.get('content-type'),/^text\/html/);
  const emptyHtml = await empty.text();
  assert.match(emptyHtml,/<title>鲸栖歌曲<\/title>/);
  assert.match(emptyHtml,/"projects":\[\]/);
  assert.match(emptyHtml,/"route":"#\/"/);
  assert.equal(emptyHtml.includes('"agentId":null'),true,'A different private conversation cannot determine the chat link');
  assert.equal((await fetch(origin)).status,404);
  const record = {scope:ownerScope(options),requestId:id,jobId:'old-job',origin:'https://music.invalid',state:'saved',
    parameters:{title:'一首 <旧歌>',style:'夜曲 & 民谣',lyrics:'一行\n<script>alert(1)</script>'},
    durationMs:88000,artifact:{path,mime:'audio/wav',size:audio.length}};
  client.save(record);
  const publication = join(root,'song-liveware.json');
  assert.equal(songPlaybackUrl(options,record),null);
  await writeFile(publication,JSON.stringify({binding:route.account,owner:'unlinked',url:'https://app-test.apps.clawling.io/'}));
  assert.equal(songPlaybackUrl(options,record),null);
  await writeFile(publication,JSON.stringify({binding:route.account,owner:route.sender,url:'https://app-test.apps.clawling.io/'}));
  assert.equal(songPlaybackUrl(options,record),'https://app-test.apps.clawling.io/song/'+id);
  platform.setPlatformState({conversationId:'direct'});
  const home = await fetch(origin,{headers:owner,redirect:'manual'});
  assert.equal(home.status,200,'The app opens its home even when a recording exists');
  const homeHtml = await home.text();
  assert.match(homeHtml,/"route":"#\/"/);
  assert.equal(homeHtml.includes('"agentId":"usr_agent"'),true,'Verified public identity supplies the owner chat link');
  const base = origin + '/song/' + id;
  assert.equal((await fetch(base)).status,404);
  assert.equal((await fetch(base+'/stream',{headers:{'x-clawchat-user-id':'unlinked'}})).status,404);
  assert.equal((await fetch(base+'/score')).status,404);
  const page = await fetch(base,{headers:owner});
  const html = await page.text();
  assert.ok(html.includes('"route":"#/p/'+id+'/v1"'));
  assert.match(html,/一首 \\u003c旧歌>/);
  assert.match(html,/夜曲 & 民谣/);
  assert.match(html,/\\u003cscript>alert\(1\)\\u003c\/script>/);
  assert.match(html,/id="bar"/);
  assert.match(html,/data-score=/);
  assert.equal(reads,0,'Opening the player does not fetch a score');
  const assets = html.match(/\/static\/(?:songsmith-i18n|abcjs)-[a-f0-9]{12}\.js/g);
  assert.equal(assets.length,2);
  for (const path of assets) assert.match((await fetch(new URL(path,base),{headers:owner})).headers.get('content-type'),/^text\/javascript/);
  const dataUrl = new URL('/api/data',base);
  assert.equal((await fetch(dataUrl)).status,404);
  const data = await (await fetch(dataUrl,{headers:owner})).json();
  assert.equal(data.agentId,'usr_agent');
  assert.equal(data.projects[0].takes[0].dur,'1:28');
  assert.equal(data.projects[0].takes[0].lyrics.sections[0].lines[1],'<script>alert(1)</script>');
  assert.deepEqual(await (await fetch(dataUrl+'?v='+data.v,{headers:owner})).json(),{unchanged:true});
  assert.match(page.headers.get('cache-control'),/no-store/);
  assert.match(page.headers.get('content-security-policy'),/script-src 'self' 'nonce-/);
  const partial = await fetch(base+'/stream',{headers:{...owner,range:'bytes=100-'}});
  assert.equal(partial.status,206);
  assert.equal(partial.headers.get('content-type'),'audio/wav');
  assert.equal(partial.headers.get('content-range'),'bytes 100-524387/1200000');
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()),audio.subarray(100,524388));
  const seek = await fetch(base+'/stream',{headers:{...owner,range:'bytes=-100'}});
  assert.equal(seek.status,206);
  assert.equal((await seek.arrayBuffer()).byteLength,100);
  assert.equal((await fetch(base+'/stream',{headers:{...owner,range:'bytes=2000000-'}})).status,416);
  const head = await fetch(base+'/stream',{method:'HEAD',headers:owner});
  assert.equal(head.headers.get('content-length'),String(audio.length));
  assert.equal(head.headers.get('content-disposition'),null);
  assert.equal((await head.arrayBuffer()).byteLength,0);
  const downloadUrl = base+'/stream?download=1';
  assert.equal((await fetch(downloadUrl)).status,404);
  const download = await fetch(downloadUrl,{headers:owner,method:'HEAD'});
  assert.equal(download.headers.get('content-disposition'),'attachment; filename="song.wav"');
  const firstScore = await fetch(base+'/score',{headers:owner});
  assert.equal(await firstScore.text(),score);
  const again = await fetch(base+'/score',{headers:owner});
  assert.equal(await again.text(),score);
  assert.equal(reads,1);

  const privateId = 'whalenest-song-' + 'c'.repeat(64);
  const privatePath = join(dir,privateId+'.wav');
  await writeFile(privatePath,audio);
  const privateRecord = {...record,requestId:privateId,parameters:{title:'仅主人可见'},artifact:{...record.artifact,path:privatePath}};
  client.save(privateRecord);
  const privateUrl = base.replace(id,privateId);
  assert.equal((await fetch(privateUrl,{headers:owner})).status,200);
  assert.equal((await fetch(privateUrl)).status,404);
  assert.match(await (await fetch(base,{headers:owner})).text(),/仅主人可见/);
  await writeFile(publication,JSON.stringify({binding:route.account,owner:route.sender,
    url:'https://app-test.apps.clawling.io/',publicDemoWorkId:id}));
  assert.equal((await fetch(base)).status,404,'A production work cannot become a public test sample');
  record.selftest = true;
  client.save(record);
  const demoPage = await fetch(base);
  assert.equal(demoPage.status,200);
  const demoHtml = await demoPage.text();
  assert.doesNotMatch(demoHtml,/仅主人可见/);
  assert.doesNotMatch(demoHtml,/usr_agent/);
  assert.ok(!demoHtml.includes(privateId));
  assert.deepEqual((await (await fetch(dataUrl)).json()).projects.map(song=>song.slug),[id]);
  const demoRoot = await fetch(origin,{redirect:'manual'});
  assert.equal(demoRoot.status,302);
  assert.equal(demoRoot.headers.get('location'),'/song/'+id);
  assert.equal((await fetch(downloadUrl,{method:'HEAD'})).headers.get('content-disposition'),null);
  assert.equal((await fetch(base+'/stream',{headers:{range:'bytes=0-29'}})).status,206);
  assert.equal((await fetch(privateUrl)).status,404);
  assert.equal((await fetch(privateUrl,{headers:owner})).status,404);
  assert.equal(songPlaybackUrl(options,privateRecord),null);
});

test('song playback serves MP3 with audio/mpeg and song.mp3 alongside historical WAV and FLAC unchanged',async t=>{
  const root=await mkdtemp(join(tmpdir(),'whalenest-song-formats-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const route={channel:'clawchat',account:'test-binding',sender:'owner',kind:'private',conversation:'direct'};
  const options={instanceId:'song-formats',dataDir:root,owners:[route],clawchat:{route},
    singing:{enabled:true,playback:{enabled:true,port:0}}};
  const dir=join(root,'media/outgoing/songs');await mkdir(dir,{recursive:true});
  const client=createSongClient(options);
  const samples=[
    ['1','mp3','audio/mpeg',Buffer.concat([Buffer.from([0x49,0x44,0x33,0x03,0x00,0x00,0x00,0x00,0x00,0x00,0xff,0xfb,0x90,0x00]),Buffer.alloc(200,0x41)])],
    ['2','wav','audio/wav',Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt historic wav body')],
    ['3','flac','audio/flac',Buffer.from('fLaC historic flac body')],
  ];
  for(const [tag,ext,mime,bytes] of samples){
    const id='whalenest-song-'+tag.repeat(64),path=join(dir,id+'.'+ext);
    await writeFile(path,bytes);
    client.save({scope:ownerScope(options),requestId:id,jobId:'job-'+ext,state:'saved',
      parameters:{title:'作品-'+ext,style:'pop',lyrics:'测试'},durationMs:15000,
      artifact:{path,mime,size:bytes.length}});
  }
  const server=await startSongPlayback(options,{client,readAgentId:async()=>null});
  t.after(()=>server.close());
  const origin='http://127.0.0.1:'+server.port,owner={'x-clawchat-user-id':route.sender};
  const data=await (await fetch(origin+'/api/data',{headers:owner})).json();
  assert.equal(data.projects.length,3);
  for(const [tag,ext,mime,bytes] of samples){
    const id='whalenest-song-'+tag.repeat(64);
    const full=await fetch(origin+'/song/'+id+'/stream',{headers:owner});
    assert.equal(full.status,200);
    assert.equal(full.headers.get('content-type'),mime);
    assert.deepEqual(Buffer.from(await full.arrayBuffer()),bytes);
    const partial=await fetch(origin+'/song/'+id+'/stream',{headers:{...owner,range:'bytes=0-9'}});
    assert.equal(partial.status,206);
    assert.equal(partial.headers.get('content-type'),mime);
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()),bytes.subarray(0,10));
    const dl=await fetch(origin+'/song/'+id+'/stream?download=1',{headers:owner,method:'HEAD'});
    assert.equal(dl.status,200);
    assert.equal(dl.headers.get('content-type'),mime);
    assert.equal(dl.headers.get('content-disposition'),`attachment; filename="song.${ext}"`);
  }
});
