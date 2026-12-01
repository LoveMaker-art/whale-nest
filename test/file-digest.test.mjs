import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {fileDigestSync} from '../src/file-digest.mjs';

test('bounded file verification preserves digest and refuses wrong length or replaced links',t=>{
 const root=mkdtempSync(join(tmpdir(),'whalenest-digest-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const file=join(root,'artifact'),bytes=Buffer.alloc(2*1024*1024+37,123);writeFileSync(file,bytes);
 assert.equal(fileDigestSync(file,{expectedSize:bytes.length}),createHash('sha256').update(bytes).digest('hex'));
 assert.throws(()=>fileDigestSync(file,{expectedSize:bytes.length-1}),/size|大小/i);
 symlinkSync(file,join(root,'link'));assert.throws(()=>fileDigestSync(join(root,'link')));
});
