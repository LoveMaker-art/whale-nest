import assert from 'node:assert/strict';
import {comparePluginVersions,validateUpdatePrerequisites,validateUpdatePath} from './plugin-release.mjs';

/** A pinned compatible updater must precede a target old clients cannot
 * safely install directly. This plans data without building or networking. */
export function planPublicationRequirements({version,prerequisites,updatePath,bootstrap}={}){
 prerequisites=validateUpdatePrerequisites(prerequisites);validateUpdatePath(updatePath,version);
 if(!prerequisites)return {prerequisites,updatePath};
 assert.ok(bootstrap&&Object.keys(bootstrap).sort().join(',')==='sha256,version','Register the published compatible updater bootstrap before declaring a platform minimum');
 assert.ok(comparePluginVersions(bootstrap.version,'1.0.0')>0,'The published 1.0.0 updater does not enforce platform minimums');
 validateUpdatePath({schema:1,steps:[bootstrap]},version);
 const steps=[...(updatePath?.steps??[])],existing=steps.find(s=>s.version===bootstrap.version);
 if(existing)assert.equal(existing.sha256,bootstrap.sha256,'Updater bootstrap checksum conflict');else steps.push(bootstrap);
 steps.sort((a,b)=>comparePluginVersions(a.version,b.version));
 const path={schema:1,steps};validateUpdatePath(path,version);
 return {prerequisites,updatePath:path};
}
