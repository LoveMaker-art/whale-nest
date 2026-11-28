import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,renameSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {comparePluginVersions,validateUpdatePrerequisites} from '../src/plugin-release.mjs';

export function editPublicationMinimum(policy,minimum,{target,bootstrap,allowLower=false}={}){
 assert.equal(policy.schema,1);const previous=policy.prerequisites?.clawchatIntegration?.minimumVersion;
 const prerequisites=minimum==='none'?null:validateUpdatePrerequisites({clawchatIntegration:{minimumVersion:minimum,upgradeVersion:target??(minimum===previous?policy.prerequisites.clawchatIntegration.upgradeVersion:minimum),officialOnly:true}});
 if(previous&&(!prerequisites||comparePluginVersions(minimum,previous)<0))assert.ok(allowLower,'Lowering or removing the audited minimum requires --allow-lower after compatibility verification');
 if(bootstrap){assert.deepEqual(Object.keys(bootstrap).sort(),['sha256','version']);comparePluginVersions(bootstrap.version,bootstrap.version);assert.match(bootstrap.sha256,/^[a-f0-9]{64}$/);}
 return {...policy,prerequisites,bootstrap:bootstrap??policy.bootstrap??null};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const [minimum,...args]=process.argv.slice(2);assert.ok(minimum,'Use set-platform-minimum.mjs VERSION|none [--target VERSION] [--bootstrap-manifest FILE] [--allow-lower]');
 const flags={};for(let i=0;i<args.length;i++){
  const a=args[i];if(a==='--allow-lower')flags.allowLower=true;
  else if(a==='--target'){assert.ok(!flags.target);flags.target=args[++i];}
  else if(a==='--bootstrap-manifest'){assert.ok(!flags.bootstrap);const metadata=JSON.parse(readFileSync(resolve(args[++i]),'utf8'));assert.ok(metadata.compatibility?.updaterFeatures?.includes('platform-minimum-v1'),'Bootstrap release has no minimum-update support');flags.bootstrap={version:metadata.version,sha256:metadata.sha256};assert.ok(comparePluginVersions(metadata.version,'1.0.0')>0,'Bootstrap must be newer than the legacy updater');}
  else throw Error('Unknown publication option: '+a);
 }
 const file=fileURLToPath(new URL('../src/assets/update-requirements.json',import.meta.url)),next=editPublicationMinimum(JSON.parse(readFileSync(file)),minimum,flags);
 writeFileSync(file+'.tmp',JSON.stringify(next,null,2)+'\n',{flag:'wx',mode:0o600});renameSync(file+'.tmp',file);
 console.log(JSON.stringify({updated:file,...next,packaged:false,published:false}));
}
