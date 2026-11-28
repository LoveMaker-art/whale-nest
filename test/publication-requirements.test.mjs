import test from 'node:test';
import assert from 'node:assert/strict';
import {planPublicationRequirements} from '../src/publication-requirements.mjs';
import {editPublicationMinimum} from '../scripts/set-platform-minimum.mjs';
const bootstrap={version:'1.0.1',sha256:'a'.repeat(64)};
test('publication minimum normalizes a single version, retains defaults and never builds or installs',()=>{
 const old={schema:1,prerequisites:null,bootstrap};
 const next=editPublicationMinimum(old,'0.2.27');
 assert.deepEqual(next.prerequisites.clawchatIntegration,{minimumVersion:'0.2.27',upgradeVersion:'0.2.27',officialOnly:true});
 assert.deepEqual(next.bootstrap,bootstrap);assert.equal(old.prerequisites,null);
 assert.throws(()=>editPublicationMinimum(next,'0.2.26'),/allow-lower/);
 assert.throws(()=>editPublicationMinimum(next,'none'),/allow-lower/);
 assert.equal(editPublicationMinimum(next,'none',{allowLower:true}).prerequisites,null);
});
test('a dependent target cannot omit its compatible updater path, and the path is pinned once',()=>{
 const prerequisites={clawchatIntegration:{minimumVersion:'0.2.27'}};
 assert.throws(()=>planPublicationRequirements({version:'1.0.2',prerequisites}),/bootstrap/);
 const result=planPublicationRequirements({version:'1.0.2',prerequisites,bootstrap});
 assert.deepEqual(result.updatePath,{schema:1,steps:[bootstrap]});assert.equal(result.prerequisites.clawchatIntegration.upgradeVersion,'0.2.27');
 assert.deepEqual(planPublicationRequirements({version:'1.0.2',...result,bootstrap}),result);
 assert.throws(()=>planPublicationRequirements({version:'1.0.2',prerequisites,bootstrap,updatePath:{schema:1,steps:[{...bootstrap,sha256:'b'.repeat(64)}]}}),/checksum conflict/);
 assert.throws(()=>planPublicationRequirements({version:'1.0.1',prerequisites,bootstrap}),/precede/);
 assert.deepEqual(planPublicationRequirements({version:'1.0.1'}),{prerequisites:undefined,updatePath:undefined});
});

test('unchanged minimum retains a previously audited newer exact platform target',()=>{
 const policy=editPublicationMinimum({schema:1},'0.2.27',{target:'0.2.29'});
 assert.equal(editPublicationMinimum(policy,'0.2.27').prerequisites.clawchatIntegration.upgradeVersion,'0.2.29');
 assert.throws(()=>planPublicationRequirements({version:'1.0.2',prerequisites:policy.prerequisites,bootstrap:{...bootstrap,version:'1.0.0'}}),/does not enforce/);
});
