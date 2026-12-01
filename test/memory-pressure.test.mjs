import test from 'node:test';
import assert from 'node:assert/strict';
import {createMemoryPressure} from '../src/memory-pressure.mjs';

test('memory admission distinguishes file cache, resident pressure and sustained recovery',()=>{
 let at=0,current=960,inactive=400,reads=0;
 const pressure=createMemoryPressure({now:()=>at,interval:5,read:path=>{
  reads++;return path.endsWith('memory.max')?'1024':path.endsWith('memory.current')?String(current):'inactive_file '+inactive;
 }});
 assert.equal(pressure(),false,'Reclaimable cache alone is not resident pressure');
 const first=reads;pressure();assert.equal(reads,first,'Multiple callers reuse the same short observation');
 at+=5;current=990;assert.equal(pressure(),true,'Hard limit proximity still defers work');
 current=700;inactive=100;
 for(let n=0;n<3;n++){at+=5;assert.equal(pressure(),n<2,'Recovery requires three clear samples');}
 at+=5;current=900;inactive=0;assert.equal(pressure(),true);
});

test('unlimited or unavailable cgroups leave platform-independent foreground behavior intact',()=>{
 assert.equal(createMemoryPressure({read:path=>path.endsWith('memory.max')?'max':'0'})(),false);
 assert.equal(createMemoryPressure({read:()=>{throw Error('not supported');}})(),false);
});
