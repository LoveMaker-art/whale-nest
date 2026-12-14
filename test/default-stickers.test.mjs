import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {mkdtemp,mkdir,readFile,writeFile,rm,symlink} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createExpressions} from '../src/expressions.mjs';
import {inspectDefaultStickerCatalog} from '../src/default-stickers.mjs';
import {verifyStickerCatalog} from '../src/sticker-catalog.mjs';
import {createStickerStore} from '../src/aurabot-stickers.generated.mjs';
import {normalize} from '../vendor/aurabot/src/core/config.js';

async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),'whalenest-default-stickers-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const dataDir=join(root,'data'),assets=join(root,'product-assets');
  await mkdir(join(dataDir,'aurabot'),{recursive:true});await mkdir(join(assets,'images'),{recursive:true});
  process.env.AURABOT_DATA_DIR=join(dataDir,'aurabot');
  const items=[];
  for(const [name,file,format]of [['预置庆祝','image.png','PNG'],['预置陪伴','animation.gif','GIF']]){
    const bytes=await readFile(new URL('./fixtures/media/'+file,import.meta.url));
    const sha256=createHash('sha256').update(bytes).digest('hex');
    await writeFile(join(assets,'images',sha256),bytes);
    items.push({name,primaryScene:'庆祝',tags:['庆祝','通用'],direction:'给对方',suggestedAutomatic:true,
      media:{sha256,format,bytes:bytes.length}});
  }
  const catalog=join(assets,'catalog.json');await writeFile(catalog,JSON.stringify({version:1,items}));
  const options={instanceId:'fixture',dataDir,cwd:root,owners:[],expressions:{enabled:true,stickerCatalog:catalog}};
  const cfg=normalize({dryRun:true,stickers:{caption:false}});
  const store=createStickerStore({getConfig:()=>cfg,log:{info(){},warn(){},debug(){}},
    onebot:{call(){throw Error('Default resources must not modify QQ favorites');}}});
  t.after(()=>store.dispose());
  const deps={getConfig:()=>cfg,store,mood:{label:()=>'',effects:()=>({sticker:1,voice:1})},
    policy:{status:()=>({settings:{paused:false}})},senderFor:()=>({send(){throw Error('Initialization must not send messages');}})};
  return {root,dataDir,assets,catalog,items,options,store,deps,
    async boot(){const service=await createExpressions({},options,deps);t.after(()=>service.dispose());return service;}};
}

test('a legacy single-sticker instance receives the reviewed defaults without overwriting its current material',async t=>{
  const f=await fixture(t),bytes=await readFile(new URL('../vendor/aurabot/assets/dafeiyu.jpg',import.meta.url));
  const old=(await f.store.addFromBuffer(bytes,{name:'原有素材',tags:['不随机','用户标签'],toQQ:false})).item;
  f.store.markUsed(old.md5);
  await mkdir(join(f.dataDir,'expressions'));await writeFile(join(f.dataDir,'expressions/seed.json'),JSON.stringify({source:'aurabot/assets/dafeiyu.jpg'}));
  const service=await f.boot();assert.equal(service.status().stickerCount,3);
  const library=f.store.library().items,retained=library.find(item=>item.md5===old.md5);
  assert.equal(retained.name,'原有素材');assert.deepEqual(retained.tags,['不随机','用户标签']);assert.equal(retained.uses,1);
  for(const item of f.items){const imported=library.find(value=>value.name===item.name);assert.deepEqual(imported.tags,['庆祝','通用','给对方']);}
});

test('normal restart preserves user edits and deletions; a complete user reset restores the protected defaults',async t=>{
  const f=await fixture(t);await f.boot();assert.equal(f.store.library().items.length,2);
  const [first,second]=f.store.library().items;
  f.store.rename(first.md5,'主人修改的名字',['不随机','用户标签'],{toQQ:false});
  await f.store.remove(second.md5,{fromQQ:false});await f.boot();
  assert.equal(f.store.library().items.length,1);assert.equal(f.store.library().items[0].name,'主人修改的名字');
  assert.deepEqual(f.store.library().items[0].tags,['不随机','用户标签']);
  await rm(f.dataDir,{recursive:true});await mkdir(join(f.dataDir,'aurabot'),{recursive:true});
  const fresh=await f.boot();assert.equal(fresh.status().stickerCount,2);
  assert.deepEqual(f.store.library().items.map(item=>item.name),f.items.map(item=>item.name));
});

test('a damaged default resource is rejected before importing a partial library',async t=>{
  const f=await fixture(t);await writeFile(join(f.assets,'images',f.items[1].media.sha256),'damaged');
  await assert.rejects(f.boot(),/Sticker file/);assert.equal(f.store.library().items.length,0);
});

test('interrupted initialization resumes without duplicating a previously imported default',async t=>{
  const f=await fixture(t),add=f.store.addFromBuffer;let interrupted=true;
  f.store.addFromBuffer=async(bytes,metadata)=>{
    if(metadata.name==='预置陪伴'&&interrupted){interrupted=false;throw Error('interrupted import');}
    return add(bytes,metadata);
  };
  await assert.rejects(f.boot(),/interrupted import/);assert.equal(f.store.library().items.length,1);
  await f.boot();assert.equal(f.store.library().items.length,2);
  await f.boot();assert.equal(f.store.library().items.length,2);
});

test('a catalog path inside erasable user data is rejected even when it links to protected resources',async t=>{
  const f=await fixture(t),link=join(f.dataDir,'catalog-link.json');await symlink(f.catalog,link);
  f.options.expressions.stickerCatalog=link;
  await assert.rejects(f.boot(),/outside user data/);assert.equal(f.store.library().items.length,0);
});

async function loadDefaultStickersWithSpies(t){
  const tag=`spy-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const registryKey=`__whalenestStickerSpy_${tag.replace(/[^a-z0-9]/gi,'_')}`;
  const stateMod=await import('../src/state.mjs');
  const catalogMod=await import('../src/sticker-catalog.mjs');
  const seedWrites=[];
  let directStickerReads=0;
  globalThis[registryKey]={
    readState:stateMod.readState,
    writeState(file,value){
      if(file.endsWith('expressions/seed.json'))seedWrites.push(structuredClone(value));
      return stateMod.writeState(file,value);
    },
    verifyStickerCatalog:catalogMod.verifyStickerCatalog,
    readVerifiedSticker(entry){
      directStickerReads++;
      return catalogMod.readVerifiedSticker(entry);
    },
  };
  const hook=registerHooks({
    resolve(specifier,context,nextResolve){
      if(context.parentURL?.includes(`case=${tag}`)){
        if(specifier==='./state.mjs')return {shortCircuit:true,url:`whalenest-spy://state/${tag}`};
        if(specifier==='./sticker-catalog.mjs')return {shortCircuit:true,url:`whalenest-spy://catalog/${tag}`};
      }
      return nextResolve(specifier,context);
    },
    load(url,context,nextLoad){
      if(url===`whalenest-spy://state/${tag}`){
        return {
          shortCircuit:true,
          format:'module',
          source:`const reg=globalThis[${JSON.stringify(registryKey)}];export const readState=reg.readState;export const writeState=reg.writeState;`,
        };
      }
      if(url===`whalenest-spy://catalog/${tag}`){
        return {
          shortCircuit:true,
          format:'module',
          source:`const reg=globalThis[${JSON.stringify(registryKey)}];export const verifyStickerCatalog=reg.verifyStickerCatalog;export const readVerifiedSticker=reg.readVerifiedSticker;`,
        };
      }
      return nextLoad(url,context);
    },
  });
  t.after(()=>{
    hook.deregister();
    delete globalThis[registryKey];
  });
  const mod=await import(`../src/default-stickers.mjs?case=${tag}`);
  return {
    ...mod,
    seedWrites,
    get directStickerReads(){return directStickerReads;},
  };
}

test('verifyStickerCatalog and inspectDefaultStickerCatalog support optional includeBytes without breaking default output',async t=>{
  const f=await fixture(t);
  const withoutBytes=verifyStickerCatalog(f.catalog);
  assert.equal(Object.hasOwn(withoutBytes,'bytesBySha256'),false);
  const withBytes=verifyStickerCatalog(f.catalog,{includeBytes:true});
  assert.ok(withBytes.bytesBySha256 instanceof Map);
  assert.equal(withBytes.bytesBySha256.size,f.items.length);
  for(const item of f.items){
    const expected=await readFile(join(f.assets,'images',item.media.sha256));
    assert.deepEqual(withBytes.bytesBySha256.get(item.media.sha256),expected);
  }
  const inspectedDefault=inspectDefaultStickerCatalog(f.options);
  assert.equal(Object.hasOwn(inspectedDefault,'bytesBySha256'),false);
  const inspectedWithBytes=inspectDefaultStickerCatalog(f.options,{includeBytes:true});
  assert.ok(inspectedWithBytes.bytesBySha256 instanceof Map);
  assert.equal(inspectedWithBytes.bytesBySha256.size,f.items.length);
});

test('batch default sticker import reuses verified bytes, writes seed.json once, and still flushes progress on interruption',async t=>{
  // 1. Fresh batch import of 3 stickers -> exactly 1 writeState to seed.json and 0 duplicate readVerifiedSticker calls
  const f=await fixture(t);
  const jpgBytes=await readFile(new URL('../vendor/aurabot/assets/dafeiyu.jpg',import.meta.url));
  const jpgSha=createHash('sha256').update(jpgBytes).digest('hex');
  await writeFile(join(f.assets,'images',jpgSha),jpgBytes);
  f.items.push({name:'预置第三张',primaryScene:'庆祝',tags:['庆祝','通用'],direction:'给对方',suggestedAutomatic:true,
    media:{sha256:jpgSha,format:'JPG',bytes:jpgBytes.length}});
  await writeFile(f.catalog,JSON.stringify({version:1,items:f.items}));

  const spied=await loadDefaultStickersWithSpies(t);
  const first=await spied.initializeDefaultStickers(f.options,f.store);
  assert.equal(first.added,3);
  assert.equal(spied.seedWrites.length,1,'Fresh batch import must write seed.json exactly once');
  assert.equal(spied.directStickerReads,0,'initializeDefaultStickers must reuse cached verified bytes');
  assert.equal(Object.keys(spied.seedWrites[0].imported).length,3);
  assert.ok(spied.seedWrites[0].catalogSha256);

  // Warm restart writes seed.json 0 additional times
  const second=await spied.initializeDefaultStickers(f.options,f.store);
  assert.equal(second.added,0);
  assert.equal(spied.seedWrites.length,1,'Warm restart with unchanged catalog must not rewrite seed.json');

  // 2. Interrupted batch import still persists already-imported progress in finally and resumes cleanly
  const f2=await fixture(t);
  await writeFile(join(f2.assets,'images',jpgSha),jpgBytes);
  f2.items.push({name:'预置第三张',primaryScene:'庆祝',tags:['庆祝','通用'],direction:'给对方',suggestedAutomatic:true,
    media:{sha256:jpgSha,format:'JPG',bytes:jpgBytes.length}});
  await writeFile(f2.catalog,JSON.stringify({version:1,items:f2.items}));

  const spied2=await loadDefaultStickersWithSpies(t);
  const origAdd=f2.store.addFromBuffer;
  let shouldFail=true;
  f2.store.addFromBuffer=async(bytes,metadata)=>{
    if(metadata.name==='预置陪伴'&&shouldFail){shouldFail=false;throw Error('interrupted batch import');}
    return origAdd(bytes,metadata);
  };
  await assert.rejects(spied2.initializeDefaultStickers(f2.options,f2.store),/interrupted batch import/);
  assert.equal(spied2.seedWrites.length,1,'Interrupted import must flush partial progress once in finally');
  assert.equal(Object.keys(spied2.seedWrites[0].imported).length,1);
  assert.equal(spied2.seedWrites[0].catalogSha256,undefined);
  assert.equal(f2.store.library().items.length,1);

  const resumed=await spied2.initializeDefaultStickers(f2.options,f2.store);
  assert.equal(resumed.added,2);
  assert.equal(spied2.seedWrites.length,2,'Resume must flush remaining progress and catalogSha256 once');
  assert.equal(Object.keys(spied2.seedWrites[1].imported).length,3);
  assert.ok(spied2.seedWrites[1].catalogSha256);
  assert.equal(f2.store.library().items.length,3);
});
