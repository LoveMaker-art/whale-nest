import assert from 'node:assert/strict';
import {constants,openSync,readSync,fstatSync,closeSync} from 'node:fs';
import {createHash} from 'node:crypto';

/** Verify the same bytes without loading a whole attachment in each worker. */
export function fileDigestSync(path,{expectedSize}={}){
 const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const before=fstatSync(fd);
  assert.ok(before.isFile(),'Artifact must be a regular file');
  assert.ok(expectedSize===undefined||before.size===expectedSize,'Artifact size changed');
  const hash=createHash('sha256'),chunk=Buffer.allocUnsafe(64*1024);let total=0,length;
  while((length=readSync(fd,chunk,0,chunk.length,null))){total+=length;assert.ok(total<=before.size,'Artifact size changed');hash.update(chunk.subarray(0,length));}
  const after=fstatSync(fd);
  assert.ok(total===before.size&&after.size===before.size&&after.mtimeMs===before.mtimeMs,'Artifact changed during verification');
  return hash.digest('hex');
 }finally{closeSync(fd);}
}
