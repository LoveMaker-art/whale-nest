import test from 'node:test';
import assert from 'node:assert/strict';
import {scryptSync} from 'node:crypto';
import {copyFileSync,mkdtempSync,mkdirSync,readdirSync,writeFileSync,readFileSync,existsSync,rmSync,statSync,chmodSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

test('idle QQ does not keep taking screenshots; a requested login stays observed through phone confirmation',()=>{
 const helper=fileURLToPath(new URL('../deploy',import.meta.url));
 const code=`import sys
sys.path.insert(0,sys.argv[1])
from qq_login_window import login_window_due
assert not login_window_due(100.7,100,wall_time=1000), 'No login request must not trigger continuous screenshots'
assert login_window_due(131,100,wall_time=1000), 'A bounded idle observation remains available'
assert login_window_due(100.7,100,requested_at=1000000,wall_time=1001)
assert login_window_due(100.7,100,requested_at=1000000,wall_time=1599), 'Phone confirmation remains observed for ten minutes'
assert not login_window_due(100.7,100,requested_at=1000000,wall_time=1601)
assert login_window_due(100.01,100,pending=True,wall_time=1601), 'Explicit owner requests wake immediately'
assert not login_window_due(101,100,requested_at=1000000,wall_time=1001,deferred=True)
assert login_window_due(102,100,requested_at=1000000,wall_time=1002,deferred=True)
assert not login_window_due(100.7,100,requested_at=2000000,wall_time=1001), 'Future timestamps do not hold a login lease'
print('Idle and active QQ observation boundaries passed')
`;
 const result=spawnSync('python3',['-c',code,helper],{encoding:'utf8'});
 assert.equal(result.status,0,result.stdout+result.stderr);
});

test('QQ service retains the resource stop and waits without relaunching the desktop under an always-restart supervisor',async t=>{
 const home=mkdtempSync(join(tmpdir(),'whalenest-qq-resource-'));
 const base=join(home,'.local/share/whale-nest/qq-gateways'),snow=join(base,'snowluma-v2.4.2');
 mkdirSync(snow,{recursive:true});mkdirSync(join(base,'desktop-deps'));
 writeFileSync(join(base,'desktop-deps/runtime-library-path.txt'),'');
 writeFileSync(join(snow,'resource-stop.json'),JSON.stringify({reason:'test memory pressure'}));
 const child=spawn('python3',[fileURLToPath(new URL('../deploy/serve-qq-gateway.py',import.meta.url))],{env:{...process.env,HOME:home},stdio:['ignore','pipe','pipe']});
 const ended=once(child,'exit');let output='';child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);
 t.after(async()=>{if(child.exitCode===null){child.kill('SIGKILL');await ended;}rmSync(home,{recursive:true,force:true});});
 const status=join(snow,'managed-status.json'),until=Date.now()+5000;
 while(!existsSync(status)&&Date.now()<until&&child.exitCode===null)await delay(20);
 assert.ok(existsSync(status),output);
 assert.equal(JSON.parse(readFileSync(status)).reason,'resource-stop');
 await delay(200);assert.equal(child.exitCode,null,'Resource stop must not exit into an automatic restart loop');
 assert.equal(existsSync(join(snow,'qq-process.json')),false,'No QQ process should be launched');
 assert.ok(existsSync(join(snow,'resource-stop.json')),'Stop requires operator review');
 child.kill('SIGTERM');const [code]=await ended;assert.equal(code,0,output);
});

test('QQ login automation refuses another PID, a different window, and any unverified refresh layout',async()=>{
 const helper=fileURLToPath(new URL('../deploy',import.meta.url));
 const code=`import sys,json
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from qq_login_window import QQLoginWindow,classify
class Probe(QQLoginWindow):
 def __init__(self,owner='42',height=460):
  super().__init__(Path('/fixture'),{},41);self.owner=owner;self.height=height;self.calls=[]
 def run(self,args,timeout=6):
  self.calls.append(args)
  if args[1]=='search':return b'11\\n'
  if args[1]=='getwindowpid':return self.owner.encode()
  if args[1]=='getwindowgeometry':return ('WIDTH=320\\nHEIGHT='+str(self.height)+'\\nX=352\\nY=154\\n').encode()
  raise AssertionError('Unexpected desktop action')
for probe in [Probe(),Probe(owner='41',height=600)]:
 assert probe.inspect()['state']=='unavailable'
 try:probe.refresh({'state':'expired','geometry':('11',352,154)})
 except RuntimeError:pass
 else:raise AssertionError('Unverified window must not receive input')
 assert not any('click' in args for args in probe.calls)
probe=Probe(owner='41');probe.window_id='12';assert probe.geometry() is None
try:probe.refresh({'state':'attention-required','geometry':('11',352,154)})
except RuntimeError:pass
else:raise AssertionError('Verification dialogs must not be clicked')
assert classify(bytes([245])*320*460*3)=='unavailable'
print('QQ login window boundaries verified')
`;
 const child=spawn('python3',['-c',code,helper],{stdio:['ignore','pipe','pipe']});let output='';
 child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);
 const [exitCode]=await once(child,'exit');assert.equal(exitCode,0,output);
});

test('QQ refresh still clicks when the pointer is already positioned over the refresh button',async()=>{
 const helper=fileURLToPath(new URL('../deploy',import.meta.url));
 const code=`import sys,subprocess
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from qq_login_window import QQLoginWindow
class Stationary(QQLoginWindow):
 def __init__(self):
  super().__init__(Path('/fixture'),{},41);self.clicked=False
 def geometry(self):return ('11',352,154)
 def inspect(self):return {'state':'expired','geometry':self.geometry()}
 def run(self,args,timeout=6):
  if '--sync' in args:raise subprocess.TimeoutExpired(args,timeout)
  if 'click' in args:self.clicked=True
  return b''
window=Stationary();window.refresh(window.inspect());assert window.clicked
print('A stationary pointer does not block the refresh click')
`;
 const child=spawn('python3',['-c',code,helper],{stdio:['ignore','pipe','pipe']});let output='';
 child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);
 const [exitCode]=await once(child,'exit');assert.equal(exitCode,0,output);
});

test('QQ keeps running above the old cache threshold and stops only for sustained hard pressure',()=>{
 const helper=fileURLToPath(new URL('../deploy',import.meta.url));
 const code=`import sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from qq_gateway_memory import GatewayMemory,process_memory
from tempfile import TemporaryDirectory
def reading(current,effective,non_file,maximum=0,oom=0):
 return dict(limit=2048,current=current,effective=effective,nonFile=non_file,
             events={'max':maximum,'oom':oom,'oom_kill':0})
guard=GatewayMemory()
for t in range(35):
 assert not guard.record(reading(1920,1742,580),t)
assert guard.deferred and len(guard.samples)==30
for t in range(3):
 assert not guard.record(reading(1500,1380,580),40+t)
 assert guard.deferred==(t<2)
assert not guard.record(reading(2000,1910,900,2),50)
assert not guard.record(reading(2020,1920,920,3),55)
assert guard.record(reading(2010,1930,900,3),60)
guard=GatewayMemory()
for t in range(2): assert not guard.record(reading(1990,1970,1870),t)
assert guard.record(reading(1990,1970,1870),2)
guard=GatewayMemory()
assert not guard.record(reading(1900,1800,1300),0)
assert guard.record(reading(2020,2000,1700,1,1),5)
assert not guard.record(reading(1700,1550,900,1,2),10)
with TemporaryDirectory() as tmp:
 root=Path(tmp)
 data={'41':(41,80),'42':(41,20),'43':(43,55),'44':(44,900)}
 for pid,(group,pss) in data.items():
  proc=root/pid;proc.mkdir()
  (proc/'stat').write_text(f'{pid} (name with spaces) S 1 {group} {group} 0')
  (proc/'smaps_rollup').write_text(f'Pss: {pss} kB\\n')
 assert process_memory({41:'qq',43:'snowluma'},procfs=root)['qq']==dict(processes=2,sampled=2,pssKiB=100)
`;
 const result=spawnSync('python3',['-B','-c',code,helper],{encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);
});

test('saved QQ account page navigates once to scan login without using the saved credentials',()=>{
 const helper=fileURLToPath(new URL('../deploy',import.meta.url));
 const code=`import sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from qq_login_window import QQLoginWindow
w=QQLoginWindow(Path('/fixture'),{},42)
clicks=[]
w._click=lambda frame,state,x,y: clicks.append((state,x,y))
a={}
for state in ('saved-account','account-picker','scan-link'):
 assert w.prepare({'state':state},a)['state']=='preparing'
 assert w.prepare({'state':state},a)['state']=='preparing'
assert clicks==[('saved-account',160,234),('account-picker',100,325),('scan-link',121,422)]
assert w.prepare({'state':'attention-required'},a)['done']
assert len(clicks)==3
`;
 const result=spawnSync('python3',['-B','-c',code,helper],{encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);
});

test('QQ cold-start account selector recognizes the wide layout and opens the verified login entry once',()=>{
 const helper=fileURLToPath(new URL('../deploy',import.meta.url));
 const fixture=fileURLToPath(new URL('./fixtures/qq-wide-saved-page-mask.json',import.meta.url));
 const code=`import sys,base64,json,zlib,struct
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from qq_login_window import QQLoginWindow,classify
size=(640,424)
pixels=bytearray([245])*(size[0]*size[1]*3)
fixture=json.loads(Path(sys.argv[2]).read_text())
def paint(item,target):
 x0,y0,x1,y1=item['bounds']
 bits=zlib.decompress(base64.b64decode(item['maskZlibBase64']))
 ink=bytes({'dark':[96,96,96],'blue':[0,120,245],'red':[245,100,90]}[item['threshold']])
 for y in range(y0,y1):
  for x in range(x0,x1):
   if bits[(y-y0)*(x1-x0)+x-x0]:
    p=(y*size[0]+x)*3;target[p:p+3]=ink
for item in fixture['masks']:paint(item,pixels)
class ColdStart(QQLoginWindow):
 def __init__(self):
  super().__init__(Path('/fixture'),{},41);self.wid='11';self.frame=pixels;self.clicks=[]
 def run(self,args,timeout=6):
  if args[0].endswith('/ffmpeg'):
   assert args[args.index('-video_size')+1]=='640x424';return self.frame
  action=args[1]
  if action=='search':return self.wid.encode()
  if action=='getwindowpid':return b'41'
  if action=='getwindowgeometry':
   return b'WIDTH=640\\nHEIGHT=424\\nX=192\\nY=172\\n' if self.wid=='11' else b'WIDTH=320\\nHEIGHT=460\\nX=352\\nY=154\\n'
  if action=='mousemove':self.clicks.append(args);return b''
  raise AssertionError('Unexpected desktop operation')
assert classify(pixels,*size)=='wide-saved-account'
assert classify(bytes([245])*len(pixels),*size)=='unavailable'
window=ColdStart();frame=window.inspect();attempt={}
assert frame['state']=='wide-saved-account'
assert window.prepare(frame,attempt)['action']=='add-account'
assert window.prepare(frame,attempt)['state']=='preparing'
assert len(window.clicks)==1 and window.clicks[0][4:6]==['460','153']
window.wid='12';assert window.geometry() is not None, 'The login flow may open a new window for the same PID'
window=ColdStart();frame=window.inspect();window.frame=bytes([245])*len(pixels)
try:window.prepare(frame,{})
except RuntimeError:pass
else:raise AssertionError('Changed layouts must not receive input')
assert not window.clicks
scan=bytearray([245])*len(pixels)
paint(fixture['scanInstruction'],scan)
ink=bytes([40,110,245])
def dot(x,y,color=ink):
 p=(y*640+x)*3;scan[p:p+3]=color
for x,y in ((454,162),(560,162),(454,269)):
 dot(x,y)
 for delta in [-12,12]:
  dot(x+delta,y);dot(x,y+delta)
for y in range(186,248,2):
 for x in range(478,549,2):dot(x,y)
window=ColdStart();window.frame=scan;frame=window.inspect()
assert frame['state']=='waiting','The new scan layout must return its QR image'
assert struct.unpack('!II',frame['image'][16:24])==(160,160)
dot(560,162,bytes([245])*3)
assert window.inspect()['state']=='unavailable','An incomplete or faded QR is not sent'
for key in ('scanExpiredLabel','scanRefreshLabel'):paint(fixture[key],scan)
frame=window.inspect();attempt={}
assert frame['state']=='expired','The desktop QR expiration page must be detected'
assert 'image' not in frame and 'attentionImage' not in frame
assert window.prepare(frame,attempt)['action']=='refresh-expired-code'
assert window.prepare(frame,attempt)['state']=='preparing'
assert len(window.clicks)==1 and window.clicks[0][4:6]==['507','227']
x0,y0,x1,y1=fixture['scanRefreshLabel']['bounds']
for y in range(y0,y1):
 for x in range(x0,x1):dot(x,y,bytes([245])*3)
assert window.inspect()['state']=='unavailable','Without the verified button, the page must stay read-only'
paint(fixture['scanRefreshHoveredLabel'],scan)
assert window.inspect()['state']=='expired','Leaving the pointer over Refresh must not hide native expiration'
`;
 const result=spawnSync('python3',['-B','-c',code,helper,fixture],{encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);
});

test('QQ shutdown waits for its exit before stopping the bus and display, including descendants',()=>{
 const helper=fileURLToPath(new URL('../deploy',import.meta.url));
 const code=`import sys,subprocess,time,os,signal
from pathlib import Path
from tempfile import TemporaryDirectory
sys.path.insert(0,sys.argv[1])
from qq_gateway_lifecycle import stop_desktop,group_alive
with TemporaryDirectory() as tmp:
 root=Path(tmp)
 child="import signal,time,sys;from pathlib import Path;p=Path(sys.argv[1]);signal.signal(signal.SIGTERM,lambda *_:(time.sleep(.15),p.write_text('done'),sys.exit(0)));p.with_suffix('.ready').write_text('ready');time.sleep(60)"
 processes={}
 for name in ('xvfb','dbus','snowluma','qq'):
  path=root/name
  processes[name]=subprocess.Popen([sys.executable,'-c',child,str(path)],start_new_session=True)
 deadline=time.monotonic()+5
 while len(list(root.glob('*.ready')))<4 and time.monotonic()<deadline:time.sleep(.02)
 stop_desktop(processes)
 assert all(p.poll() is not None for p in processes.values())
 assert all((root/name).exists() for name in processes)
 times={name:(root/name).stat().st_mtime_ns for name in processes}
 assert times['qq']<times['snowluma']<times['dbus']<times['xvfb'],times
 stop_desktop(processes)
 # A leader that already exited must not hide its still-running descendants.
 leader=subprocess.Popen([sys.executable,'-c',"import subprocess;subprocess.Popen(['sleep','60'])"],start_new_session=True)
 leader.wait()
 stop_desktop({'qq':leader})
 if Path('/proc').exists():assert not group_alive(leader.pid)
`;
 const result=spawnSync('python3',['-B','-c',code,helper],{encoding:'utf8',timeout:30000});assert.equal(result.status,0,result.stderr);
});

test('Electron main exits while its renderer is still alive, then remaining renderer is drained',()=>{
 const helper=fileURLToPath(new URL('../deploy',import.meta.url));
 const code=`import sys,subprocess,time
from pathlib import Path
from tempfile import TemporaryDirectory
sys.path.insert(0,sys.argv[1])
from qq_gateway_lifecycle import stop_group
with TemporaryDirectory() as tmp:
 p=Path(tmp)
 renderer="import sys,signal,time;from pathlib import Path;p=Path(sys.argv[1]);signal.signal(signal.SIGTERM,lambda *_:(p.write_text('terminated'),sys.exit(0)));p.with_suffix('.ready').write_text('ready');time.sleep(60)"
 main="import sys,signal,time,subprocess;from pathlib import Path;p=Path(sys.argv[1]);c=subprocess.Popen([sys.executable,'-c',sys.argv[2],str(p/'renderer')]);signal.signal(signal.SIGTERM,lambda *_:(time.sleep(.1),sys.exit(71 if (p/'renderer').exists() else 0)));(p/'main.ready').write_text('ready');time.sleep(60)"
 proc=subprocess.Popen([sys.executable,'-c',main,str(p),renderer],start_new_session=True)
 deadline=time.monotonic()+5
 while not (p/'renderer.ready').exists() and time.monotonic()<deadline:time.sleep(.02)
 stop_group(proc)
 assert proc.returncode==0,proc.returncode
 assert (p/'renderer').exists()
`;
 const result=spawnSync('python3',['-B','-c',code,helper],{encoding:'utf8',timeout:15000});assert.equal(result.status,0,result.stderr);
});

test('stopping during Popen registration or a held waitpid lock drains children outside the signal handler',()=>{
 const path=fileURLToPath(new URL('../deploy/serve-qq-gateway.py',import.meta.url));
 const helper=fileURLToPath(new URL('../deploy',import.meta.url));
 const code=`import ast,sys,os,signal,subprocess,time,json
from pathlib import Path
from tempfile import TemporaryDirectory
sys.path.insert(0,sys.argv[2])
from qq_gateway_lifecycle import stop_desktop,group_alive
source=ast.parse(Path(sys.argv[1]).read_text())
nodes=[n for n in source.body if isinstance(n,(ast.FunctionDef,ast.ClassDef)) and n.name in ['StopRequested','save','start','stop','request_stop']]
exec(compile(ast.Module(body=nodes,type_ignores=[]),'gateway-lifecycle','exec'))
with TemporaryDirectory() as tmp:
 snow=Path(tmp);children=[];named_children={};stopping=False;closing=False;stop_signal=None
 signal.signal(signal.SIGTERM,request_stop)
 actual=subprocess.Popen
 def during_start(*args,**kwargs):
  child=actual(*args,**kwargs);os.kill(os.getpid(),signal.SIGTERM);return child
 subprocess.Popen=during_start
 try:
  try:start('qq',['sleep','60'],dict(os.environ))
  except StopRequested:pass
 finally:
  subprocess.Popen=actual;stop()
 assert len(children)==1 and children[0].poll() is not None and not group_alive(children[0].pid)
 children=[];named_children={};stopping=False;closing=False;stop_signal=None
 child=actual(['sleep','60'],start_new_session=True);children.append(child);named_children['qq']=child
 try:
  with child._waitpid_lock:os.kill(os.getpid(),signal.SIGTERM)
 except StopRequested:pass
 finally:stop()
 assert child.poll() is not None and not group_alive(child.pid)
`;
 const result=spawnSync('python3',['-B','-c',code,path,helper],{encoding:'utf8',timeout:15000});assert.equal(result.status,0,result.stderr);
});

test('shutdown reaps the child even if Popen polling was interrupted with its waitpid lock held',()=>{
 const helper=fileURLToPath(new URL('../deploy',import.meta.url));
 const code=`import sys,subprocess,os
sys.path.insert(0,sys.argv[1])
from qq_gateway_lifecycle import stop_group,leader_alive
from unittest.mock import patch
from pathlib import Path
child=subprocess.Popen(['sleep','60'],start_new_session=True)
with child._waitpid_lock:stop_group(child)
assert child.returncode is not None
with patch.object(Path,'exists',return_value=True),patch.object(Path,'read_text',side_effect=ProcessLookupError(3,'process exited while reading stat')):
 assert not leader_alive(123)
`;
 const result=spawnSync('python3',['-B','-c',code,helper],{encoding:'utf8',timeout:15000});assert.equal(result.status,0,result.stderr);
});

test('an optional QQ failure retains its deferred result after cleanup so other background work can continue',()=>{
 const path=fileURLToPath(new URL('../deploy/serve-qq-gateway.py',import.meta.url));
 const helper=fileURLToPath(new URL('../deploy',import.meta.url));
 const code=`import ast,sys,os,signal,subprocess,time,json,traceback
from pathlib import Path
from tempfile import TemporaryDirectory
sys.path.insert(0,sys.argv[2])
from qq_gateway_lifecycle import stop_desktop
source=ast.parse(Path(sys.argv[1]).read_text())
nodes=[n for n in source.body if isinstance(n,ast.FunctionDef) and n.name in ['save','stop']]
exec(compile(ast.Module(body=nodes,type_ignores=[]),'gateway-cleanup','exec'))
final=next(n.finalbody for stmt in source.body for n in (stmt.body if isinstance(stmt,ast.If) else [stmt]) if isinstance(n,ast.Try) and n.finalbody)
with TemporaryDirectory() as tmp:
 snow=Path(tmp);login=snow/'login';login.mkdir();startup={'coreEpoch':'current'}
 for expected,sig in [('startup-deferred',None),('stopped',signal.SIGTERM),('resource-stop',None)]:
  if expected=='resource-stop':(snow/'resource-stop.json').write_text('{}')
  stopping=False;closing=False;stop_signal=sig;named_children={}
  exec(compile(ast.Module(body=final,type_ignores=[]),'gateway-finally','exec'))
  saved=json.loads((snow/'managed-status.json').read_text())
  assert saved['reason']==expected,saved
  assert saved['coreEpoch']=='current'
`;
 const result=spawnSync('python3',['-B','-c',code,path,helper],{encoding:'utf8',timeout:15000});assert.equal(result.status,0,result.stderr);
});

test('QQ pre-stop hook waits for the guardian and all owned groups, including children registered during startup',()=>{
 const helper=fileURLToPath(new URL('../deploy',import.meta.url));
 const code=`import sys,subprocess,time,json,os,signal,importlib.util
from pathlib import Path
from tempfile import TemporaryDirectory
sys.path.insert(0,sys.argv[1])
spec=importlib.util.spec_from_file_location('qq_pre_stop',Path(sys.argv[1])/'qq-pre-stop.py');hook=importlib.util.module_from_spec(spec);spec.loader.exec_module(hook)
with TemporaryDirectory() as tmp:
 root=Path(tmp)
 worker=root/'worker.py';worker.write_text('import time;time.sleep(60)')
 guardian=root/'guardian.py'
 guardian.write_text("import sys,os,signal,time,subprocess,json;from pathlib import Path;root=Path(sys.argv[1]);child=subprocess.Popen([sys.executable,str(root/'worker.py')],start_new_session=True);(root/'ready').write_text(str(os.getpid()))\\ndef stop(*_):\\n (root/'qq-process.json').write_text(json.dumps({'pid':child.pid,'managedBy':os.getpid()}));time.sleep(.2);child.terminate();child.wait();sys.exit(0)\\nsignal.signal(signal.SIGTERM,stop)\\nwhile True:time.sleep(.05)\\n")
 child=subprocess.Popen([sys.executable,str(guardian),str(root)],start_new_session=True)
 try:
  deadline=time.monotonic()+5
  while not (root/'ready').exists() and time.monotonic()<deadline:time.sleep(.02)
  result=hook.stop_guardian(child.pid,root,timeout=5)
  child.wait(timeout=5)
  assert result['state']=='stopped' and len(result['groups'])==1,result
  assert child.returncode==0
 finally:
  if child.poll() is None:os.killpg(child.pid,signal.SIGKILL);child.wait()
 # Discovery accepts only this user's exact Python script and refuses duplicates.
 proc=root/'proc';proc.mkdir()
 for pid,argv in [(71,['python3','/expected/serve-qq-gateway.py']),(72,['python3','/other.py'])]:
  entry=proc/str(pid);entry.mkdir();(entry/'cmdline').write_bytes(bytes([0]).join(a.encode() for a in argv)+bytes([0]))
 assert hook.find_guardian(Path('/expected/serve-qq-gateway.py'),proc)==71
 (proc/'72/cmdline').write_bytes((proc/'71/cmdline').read_bytes())
 try:hook.find_guardian(Path('/expected/serve-qq-gateway.py'),proc)
 except RuntimeError:pass
 else:raise AssertionError('An ambiguous guardian must not receive a signal')
`;
 const result=spawnSync('python3',['-B','-c',code,helper],{encoding:'utf8',timeout:15000});assert.equal(result.status,0,result.stderr);
});

test('QQ distinguishes a known informational restriction, phone confirmation and unknown dialogs; retry recovers once',async()=>{
 const helper=fileURLToPath(new URL('../deploy',import.meta.url));
 const fixture=fileURLToPath(new URL('./fixtures/qq-risk-message-mask.json',import.meta.url));
 const code=`import sys,json,zlib,base64
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from qq_login_window import QQLoginWindow,classify
def blank(dimmed=False):
 rgb=bytearray([122 if dimmed else 245])*(320*460*3)
 for y in range(50,58):
  for x in range(140,148):rgb[(y*320+x)*3:(y*320+x)*3+3]=bytes([80,120,240])
 return rgb
fixture=json.loads(Path(sys.argv[2]).read_text());mask=zlib.decompress(base64.b64decode(fixture['maskZlibBase64']))
risk=blank(True)
for y in range(63):
 for x in range(250):
  v=0 if mask[y*250+x] else 255;i=((y+195)*320+x+35)*3;risk[i:i+3]=bytes([v,v,v])
assert classify(risk)=='security-restricted','The actual static warning must be a terminal restriction, not generic preparation'
unknown=blank(True);assert classify(unknown)=='attention-required'
scanned=blank()
for y in range(304,317):
 for x in range(122,135):scanned[(y*320+x)*3:(y*320+x)*3+3]=bytes([0,153,255])
# The real scan-success label starts immediately to the right of the icon.
scanned[(310*320+140)*3:(310*320+140)*3+3]=bytes([0,0,0])
assert classify(scanned)=='scanned','A blue scan result is not a QR preparation state'
class Actions(QQLoginWindow):
 def __init__(self):super().__init__(Path('/fixture'),{},41);self.actions=[]
 def dismiss_security_notice(self,frame):self.actions.append('dismiss-known-notice')
 def cancel_scanned(self,frame):self.actions.append('cancel-old-request')
 def refresh(self,frame):self.actions.append('refresh-expired')
w=Actions();attempt={'refresh':False}
assert w.prepare({'state':'scanned'},attempt)['state']=='scanned';assert not w.actions,'Ordinary waiting must not cancel a phone verification'
attempt={'refresh':False}
assert w.prepare({'state':'security-restricted'},attempt)['state']=='preparing'
assert w.prepare({'state':'scanned'},attempt)['state']=='preparing'
assert w.prepare({'state':'scanned'},attempt)['state']=='preparing'
assert w.prepare({'state':'waiting'},attempt)['done']
assert w.actions==['dismiss-known-notice','cancel-old-request'],'Each retry step happens once'
w=Actions();attempt={};w.prepare({'state':'security-restricted'},attempt)
assert w.prepare({'state':'security-restricted'},attempt)['state']=='security-restricted';assert len(w.actions)==1,'A recurring restriction must never create an automatic login retry loop'
w=Actions();assert w.prepare({'state':'attention-required'}, {})['done'];assert not w.actions,'Unknown verification dialogs remain untouched'
print('QQ login recovery boundaries verified')
`;
 const child=spawn('python3',['-c',code,helper,fixture],{stdio:['ignore','pipe','pipe']});let output='';
 child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);
 const [exitCode]=await once(child,'exit');assert.equal(exitCode,0,output);
});

test('SnowLuma API transient jitter backs off instead of tearing down QQ+Xvfb, and startup-deferred writes coreEpoch with on-demand refresh',()=>{
 const path=fileURLToPath(new URL('../deploy/serve-qq-gateway.py',import.meta.url));
 const helper=fileURLToPath(new URL('../deploy',import.meta.url));
 const code=`import ast,sys,json,os,signal,subprocess,time
from pathlib import Path
from tempfile import TemporaryDirectory
sys.path.insert(0,sys.argv[2])
from qq_gateway_lifecycle import group_alive,leader_alive,stop_desktop,STOP_BUDGETS
src_text=Path(sys.argv[1]).read_text()
source=ast.parse(src_text)
# Verify startup wait loop writes coreEpoch on startup-deferred
assert "'coreEpoch': startup.get('coreEpoch')" in src_text or '"coreEpoch": startup.get("coreEpoch")' in src_text
wanted={'API_FAILURE_THRESHOLD','API_BACKOFF_BASE','API_BACKOFF_MAX','poll_snowluma_state','refresh_startup_info','cleanup_orphans'}
nodes=[n for n in source.body if (isinstance(n,(ast.FunctionDef,ast.ClassDef)) and n.name in wanted) or (isinstance(n,ast.Assign) and any(isinstance(t,ast.Name) and t.id in wanted for t in n.targets))]
ns={'os':os,'signal':signal,'subprocess':subprocess,'time':time,'json':json,'Path':Path,'group_alive':group_alive,'leader_alive':leader_alive}
exec(compile(ast.Module(body=nodes,type_ignores=[]),'gateway-resilience','exec'),ns)
poll=ns['poll_snowluma_state']
threshold=ns['API_FAILURE_THRESHOLD']
assert threshold>=3
# Transient disconnect / HTTP jitter backs off without raising, then resets on recovery
fails=0
for step in range(threshold-1):
 conn,logged,fails,backoff=poll(lambda: (_ for _ in ()).throw(OSError('blip')), 42, fails)
 assert not conn and not logged and fails==step+1 and backoff>0
conn,logged,fails,backoff=poll(lambda: [{'pid':42,'connected':True,'loggedIn':True}], 42, fails)
assert conn and logged and fails==0 and backoff==0
# Consecutive failures reaching threshold raises
fails=0
for step in range(threshold-1):
 conn,logged,fails,backoff=poll(lambda: [{'pid':42,'connected':False}], 42, fails)
 assert not conn and fails==step+1
try:
 poll(lambda: [{'pid':42,'connected':False}], 42, fails)
 raise AssertionError('Expected RuntimeError on threshold')
except RuntimeError:
 pass

# refresh_startup_info refreshes coreEpoch/identity dynamically instead of caching stale values
with TemporaryDirectory() as tmp:
 root=Path(tmp)
 probe=root/'probe.py'
 epoch_file=root/'epoch.txt'
 epoch_file.write_text('epoch-1')
 probe.write_text("import json,sys;from pathlib import Path;e=Path(sys.argv[1]).read_text();print(json.dumps({'coreEpoch':e,'identity':{'agent':'a1'},'platformInstanceId':'p1','qqAllowed':True}))")
 info=ns['refresh_startup_info'](probe,{'coreEpoch':'old'},cmd=[sys.executable,str(probe),str(epoch_file)])
 assert info['coreEpoch']=='epoch-1'
 epoch_file.write_text('epoch-2')
 info=ns['refresh_startup_info'](probe,info,cmd=[sys.executable,str(probe),str(epoch_file)])
 assert info['coreEpoch']=='epoch-2'

 # cleanup_orphans cleans dead-guardian child groups, stale X lock, and session-bus, leaving live-guardian children untouched
 orphan=subprocess.Popen([sys.executable,'-c','import time;time.sleep(60)'],start_new_session=True)
 kept=subprocess.Popen([sys.executable,'-c','import time;time.sleep(60)'],start_new_session=True)
 try:
  (root/'qq-process.json').write_text(json.dumps({'pid':orphan.pid,'managedBy':99999999}))
  (root/'snowluma-process.json').write_text(json.dumps({'pid':kept.pid,'managedBy':os.getppid()}))
  xlock=root/'.X99-lock';xlock.write_text('99999999\\n')
  bus=root/'session-bus';bus.write_text('stale')
  ns['cleanup_orphans'](root,display_lock=xlock,session_bus=bus)
  assert not group_alive(orphan.pid),'Orphan group from dead guardian must be terminated'
  assert not (root/'qq-process.json').exists()
  assert not xlock.exists(),'Stale X lock must be removed'
  assert not bus.exists(),'Stale session-bus must be removed'
  assert leader_alive(kept.pid),'Child of live guardian must not be killed'
 finally:
  for p in (orphan,kept):
   if p.poll() is None:
    try: os.killpg(p.pid,signal.SIGKILL)
    except ProcessLookupError: pass
    p.wait()

# Tightened stop_desktop total worst-case budget fits within qq-pre-stop 20s budget
worst_case=sum(g+kw+2*gw for g,kw,gw in STOP_BUDGETS.values())
assert worst_case<20, f'Worst-case desktop shutdown {worst_case}s exceeds 20s pre-stop budget'
`;
 const result=spawnSync('python3',['-B','-c',code,path,helper],{encoding:'utf8',timeout:20000});
 assert.equal(result.status,0,result.stdout+result.stderr);
});

test('fresh clone QQ gateway bootstrap generates 0600 credentials, SnowLuma scrypt webui.json, runtime.json, onebot.json and is idempotent',t=>{
 const scriptPath=fileURLToPath(new URL('../deploy/serve-qq-gateway.py',import.meta.url));
 const helperDir=fileURLToPath(new URL('../deploy',import.meta.url));
 const root=mkdtempSync(join(tmpdir(),'whalenest-qq-bootstrap-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));

 const homeDir=join(root,'home');
 const snowDir=join(homeDir,'.local/share/whale-nest/qq-gateways/snowluma-v2.4.2');
 mkdirSync(snowDir,{recursive:true});

 const pyRunBootstrap=`import importlib.util, sys
from pathlib import Path
sys.path.insert(0, sys.argv[2])
spec = importlib.util.spec_from_file_location('serve_qq_gateway', sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
mod.ensure_managed_qq_bootstrap(Path(sys.argv[3]), home_dir=Path(sys.argv[4]))
`;

 // 1. Run bootstrap on completely empty snowluma directory (direct module import must not execute __main__)
 const first=spawnSync('python3',['-B','-c',pyRunBootstrap,scriptPath,helperDir,snowDir,homeDir],{
  encoding:'utf8',
  env:{...process.env,HOME:homeDir},
 });
 assert.equal(first.status,0,first.stdout+first.stderr);

 // Verify directories 0700
 assert.equal(statSync(join(snowDir,'connection-secrets')).mode&0o777,0o700);
 assert.equal(statSync(join(snowDir,'config')).mode&0o777,0o700);

 // Verify all generated files exist with 0600 permissions
 const expectedFiles=[
  'managed-desktop.json',
  'operator-credentials.json',
  'connection-secrets/console-password',
  'connection-secrets/http-token',
  'connection-secrets/ws-token',
  'config/webui.json',
  'config/runtime.json',
  'config/onebot.json',
 ];
 for(const rel of expectedFiles){
  const full=join(snowDir,rel);
  assert.ok(existsSync(full),`missing ${rel}`);
  assert.equal(statSync(full).mode&0o777,0o600,`${rel} must be mode 0600`);
 }

 // a) managed-desktop.json
 const desktop=JSON.parse(readFileSync(join(snowDir,'managed-desktop.json'),'utf8'));
 assert.deepEqual(desktop,{profile:join(homeDir,'.config/QQ')});

 // b) credentials consistency & entropy
 const opCreds=JSON.parse(readFileSync(join(snowDir,'operator-credentials.json'),'utf8'));
 const consolePw=readFileSync(join(snowDir,'connection-secrets/console-password'),'utf8').trim();
 const httpToken=readFileSync(join(snowDir,'connection-secrets/http-token'),'utf8').trim();
 const wsToken=readFileSync(join(snowDir,'connection-secrets/ws-token'),'utf8').trim();
 assert.equal(opCreds.webuiPassword,consolePw);
 assert.ok(consolePw.length>=28&&consolePw.endsWith('Aa1!'));
 assert.ok(httpToken.length>=32);
 assert.ok(wsToken.length>=32);
 assert.notEqual(httpToken,wsToken);

 // c) config/webui.json verified with exact Node crypto.scryptSync parameters
 const webui=JSON.parse(readFileSync(join(snowDir,'config/webui.json'),'utf8'));
 assert.match(webui.passwordHash,/^[0-9a-f]{128}$/);
 assert.match(webui.passwordSalt,/^[0-9a-f]{32}$/);
 assert.equal(webui.mustChangePassword,false);
 assert.match(webui.generatedAt,/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
 assert.match(webui.updatedAt,/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
 const expectedHash=scryptSync(consolePw,Buffer.from(webui.passwordSalt,'hex'),64,{N:16384,r:8,p:1}).toString('hex');
 assert.equal(webui.passwordHash,expectedHash);

 // d) config/runtime.json
 const runtime=JSON.parse(readFileSync(join(snowDir,'config/runtime.json'),'utf8'));
 assert.deepEqual(runtime,{
  webuiPort:5099,
  hookAutoLoad:false,
  webuiHost:'127.0.0.1',
  webuiTls:{enabled:false},
  trustProxy:'',
  logMaxTotalMb:1024,
  logRetainDays:7,
  logPerUin:false,
 });

 // e) config/onebot.json matches connection-secrets tokens
 const onebot=JSON.parse(readFileSync(join(snowDir,'config/onebot.json'),'utf8'));
 assert.equal(onebot.networks.httpServers[0].host,'127.0.0.1');
 assert.equal(onebot.networks.httpServers[0].port,3000);
 assert.equal(onebot.networks.httpServers[0].accessToken,httpToken);
 assert.equal(onebot.networks.wsServers[0].host,'127.0.0.1');
 assert.equal(onebot.networks.wsServers[0].port,3001);
 assert.equal(onebot.networks.wsServers[0].role,'Universal');
 assert.equal(onebot.networks.wsServers[0].accessToken,wsToken);
 assert.equal(typeof onebot.statusCommand,'object');
 assert.equal(typeof onebot.historySync,'object');
 assert.equal(typeof onebot.notifications,'object');

 // 2. Idempotency: second call does not overwrite any existing credentials or configs
 const snapshot=Object.fromEntries(expectedFiles.map(rel=>[rel,readFileSync(join(snowDir,rel),'utf8')]));
 const second=spawnSync('python3',['-B','-c',pyRunBootstrap,scriptPath,helperDir,snowDir,homeDir],{
  encoding:'utf8',
  env:{...process.env,HOME:homeDir},
 });
 assert.equal(second.status,0,second.stdout+second.stderr);
 for(const rel of expectedFiles){
  assert.equal(readFileSync(join(snowDir,rel),'utf8'),snapshot[rel],`${rel} must not be overwritten on repeat call`);
 }

 // 3. Partial existing credential reuse: existing console-password is reused for missing operator-credentials.json & webui.json
 const snowDir2=join(root,'snow-partial');
 mkdirSync(join(snowDir2,'connection-secrets'),{recursive:true});
 const presetPw='PresetClonePassword99Aa1!';
 writeFileSync(join(snowDir2,'connection-secrets/console-password'),presetPw,{mode:0o600});
 const partial=spawnSync('python3',['-B','-c',pyRunBootstrap,scriptPath,helperDir,snowDir2,homeDir],{
  encoding:'utf8',
  env:{...process.env,HOME:homeDir},
 });
 assert.equal(partial.status,0,partial.stdout+partial.stderr);
 assert.equal(JSON.parse(readFileSync(join(snowDir2,'operator-credentials.json'),'utf8')).webuiPassword,presetPw);
 const webui2=JSON.parse(readFileSync(join(snowDir2,'config/webui.json'),'utf8'));
 assert.equal(
  webui2.passwordHash,
  scryptSync(presetPw,Buffer.from(webui2.passwordSalt,'hex'),64,{N:16384,r:8,p:1}).toString('hex'),
 );

 // 4. Partial existing credential reuse (reverse): existing operator-credentials.json is reused for missing console-password
 const snowDir3=join(root,'snow-partial-op');
 mkdirSync(snowDir3,{recursive:true});
 const presetOpPw='OperatorOnlySecret88Aa1!';
 writeFileSync(join(snowDir3,'operator-credentials.json'),JSON.stringify({webuiPassword:presetOpPw}),{mode:0o600});
 const partialOp=spawnSync('python3',['-B','-c',pyRunBootstrap,scriptPath,helperDir,snowDir3,homeDir],{
  encoding:'utf8',
  env:{...process.env,HOME:homeDir},
 });
 assert.equal(partialOp.status,0,partialOp.stdout+partialOp.stderr);
 assert.equal(readFileSync(join(snowDir3,'connection-secrets/console-password'),'utf8').trim(),presetOpPw);
 const webui3=JSON.parse(readFileSync(join(snowDir3,'config/webui.json'),'utf8'));
 assert.equal(
  webui3.passwordHash,
  scryptSync(presetOpPw,Buffer.from(webui3.passwordSalt,'hex'),64,{N:16384,r:8,p:1}).toString('hex'),
 );
});

test('QQ gateway Python entrypoints do not generate __pycache__ or *.pyc even when invoked without -B',async t=>{
 const deploySrc=fileURLToPath(new URL('../deploy',import.meta.url));
 const root=mkdtempSync(join(tmpdir(),'whalenest-qq-nopyc-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));

 const tempDeploy=join(root,'deploy');
 mkdirSync(tempDeploy,{recursive:true});
 for(const name of readdirSync(deploySrc)){
  if(name.endsWith('.py')){
   copyFileSync(join(deploySrc,name),join(tempDeploy,name));
  }
 }

 const findBytecode=dir=>{
  const hits=[];
  for(const entry of readdirSync(dir,{withFileTypes:true})){
   const full=join(dir,entry.name);
   if(entry.isDirectory()){
    if(entry.name==='__pycache__')hits.push(full);
    else hits.push(...findBytecode(full));
   }else if(entry.name.endsWith('.pyc')){
    hits.push(full);
   }
  }
  return hits;
 };

 const cleanEnv={...process.env};
 delete cleanEnv.PYTHONDONTWRITEBYTECODE;

 // 1. Import-level check via runpy.run_path (no -B, no PYTHONDONTWRITEBYTECODE) for serve-qq-gateway.py, stop-qq-desktop.py, qq-pre-stop.py
 const probeCode=`import runpy, sys
sys.path.insert(0, sys.argv[1])
for script in ('serve-qq-gateway.py', 'stop-qq-desktop.py', 'qq-pre-stop.py'):
    for mod_name in ('qq_gateway_lifecycle', 'qq_login_window', 'qq_gateway_memory'):
        sys.modules.pop(mod_name, None)
    sys.dont_write_bytecode = False
    ns = runpy.run_path(sys.argv[1] + '/' + script, run_name='probe_' + script.replace('-', '_').replace('.py', ''))
    assert sys.dont_write_bytecode is True, f'{script} did not set sys.dont_write_bytecode = True'
`;
 const probeRes=spawnSync('python3',['-c',probeCode,tempDeploy],{encoding:'utf8',env:cleanEnv});
 assert.equal(probeRes.status,0,probeRes.stdout+probeRes.stderr);
 assert.deepEqual(findBytecode(tempDeploy),[],'Importing deploy/*.py via runpy without -B must not create __pycache__ or *.pyc');

 // 2. Direct invocation of serve-qq-gateway.py without -B (resource-stop path exits cleanly on SIGTERM after importing all helpers)
 const home=join(root,'home');
 const base=join(home,'.local/share/whale-nest/qq-gateways');
 const snow=join(base,'snowluma-v2.4.2');
 mkdirSync(snow,{recursive:true});
 mkdirSync(join(base,'desktop-deps'),{recursive:true});
 writeFileSync(join(base,'desktop-deps/runtime-library-path.txt'),'');
 writeFileSync(join(snow,'resource-stop.json'),JSON.stringify({reason:'bytecode-check'}));
 const gwChild=spawn('python3',[join(tempDeploy,'serve-qq-gateway.py')],{
  env:{...cleanEnv,HOME:home},
  stdio:['ignore','pipe','pipe'],
 });
 const gwEnded=once(gwChild,'exit');
 let gwOut='';
 gwChild.stdout.on('data',b=>gwOut+=b);
 gwChild.stderr.on('data',b=>gwOut+=b);
 t.after(async()=>{if(gwChild.exitCode===null){gwChild.kill('SIGKILL');await gwEnded;}});
 const statusPath=join(snow,'managed-status.json');
 const deadline=Date.now()+5000;
 while(!existsSync(statusPath)&&Date.now()<deadline&&gwChild.exitCode===null)await delay(20);
 assert.ok(existsSync(statusPath),gwOut);
 gwChild.kill('SIGTERM');
 const [gwCode]=await gwEnded;
 assert.equal(gwCode,0,gwOut);
 assert.deepEqual(findBytecode(tempDeploy),[],'Direct invocation of serve-qq-gateway.py without -B must not create __pycache__ or *.pyc');

 // 3. Direct invocation of stop-qq-desktop.py without -B
 const fakeSupervisord=join(root,'fake-supervisord');
 writeFileSync(fakeSupervisord,'#!/bin/sh\necho "no such process whalenest-qq" >&2\nexit 1\n');
 chmodSync(fakeSupervisord,0o700);
 const stopRes=spawnSync('python3',[join(tempDeploy,'stop-qq-desktop.py')],{
  encoding:'utf8',
  env:{...cleanEnv,HOME:home,WHALENEST_SUPERVISORD_BIN:fakeSupervisord},
 });
 assert.equal(stopRes.status,0,stopRes.stdout+stopRes.stderr);
 assert.equal(JSON.parse(stopRes.stdout).state,'stopped');
 assert.deepEqual(findBytecode(tempDeploy),[],'Direct invocation of stop-qq-desktop.py without -B must not create __pycache__ or *.pyc');
});

test('R5: serve-qq-gateway waits for SnowLuma PID discovery, retries transient /load failures, and fails cleanly on early QQ exit or retry exhaustion',()=>{
 const scriptPath=fileURLToPath(new URL('../deploy/serve-qq-gateway.py',import.meta.url));
 const helperDir=fileURLToPath(new URL('../deploy',import.meta.url));
 const code=`import importlib.util, json, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, sys.argv[2])
spec = importlib.util.spec_from_file_location('serve_qq_gateway', sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

assert hasattr(mod, 'attach_managed_qq'), 'serve-qq-gateway.py must define attach_managed_qq'
src = Path(sys.argv[1]).read_text()
assert 'attach_managed_qq(' in src, '__main__ must call attach_managed_qq instead of unguarded /load'

class FakeProc:
    def __init__(self, pid, exit_after=None):
        self.pid = pid
        self.exit_after = exit_after
        self.polls = 0
    def poll(self):
        self.polls += 1
        if self.exit_after is not None and self.polls >= self.exit_after:
            return 1
        return None

def run_stub(handler_factory):
    server = ThreadingHTTPServer(('127.0.0.1', 0), handler_factory)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f'http://127.0.0.1:{server.server_port}/api/'

# 1. Race recovery: 1st GET /processes misses PID -> 2nd finds PID -> 1st /load returns 500 -> 2nd returns success:false -> 3rd succeeds
events = []
state = {'gets': 0, 'loads': 0}
class RaceHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args): pass
    def do_GET(self):
        assert self.headers.get('x-snowluma-token') == 'tok-race'
        events.append(('GET', self.path))
        state['gets'] += 1
        payload = {'list': []} if state['gets'] == 1 else {'list': [{'pid': 43210, 'connected': False}]}
        body = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header('content-type', 'application/json')
        self.end_headers()
        self.wfile.write(body)
    def do_POST(self):
        assert self.headers.get('x-snowluma-token') == 'tok-race'
        self.rfile.read(int(self.headers.get('content-length') or 0))
        events.append(('POST', self.path))
        state['loads'] += 1
        if state['loads'] == 1:
            body = b'{"error":"not ready"}'
            self.send_response(500)
            self.send_header('content-type', 'application/json')
            self.send_header('content-length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        payload = {'success': False, 'message': 'transient'} if state['loads'] == 2 else {'success': True}
        body = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

server, base_url = run_stub(RaceHandler)
try:
    call_api = lambda route, data=None, token=None, timeout=10: mod.api(route, data=data, token=token, timeout=timeout, base_url=base_url)
    res = mod.attach_managed_qq(
        FakeProc(43210), FakeProc(54321), 'tok-race',
        call_api=call_api,
        discovery_timeout=5.0, discovery_interval=0.02,
        load_attempts=4, load_retry_delay=0.02,
    )
    assert res.get('success') is True, res
    assert events == [
        ('GET', '/api/processes'),
        ('GET', '/api/processes'),
        ('POST', '/api/processes/43210/load'),
        ('POST', '/api/processes/43210/load'),
        ('POST', '/api/processes/43210/load'),
    ], events
finally:
    server.shutdown()
    server.server_close()

# 2. Early QQ process exit during discovery aborts immediately without waiting full timeout
counters = {'empty_gets': 0, 'fail_loads': 0}
class EmptyHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args): pass
    def do_GET(self):
        counters['empty_gets'] += 1
        body = json.dumps({'list': []}).encode()
        self.send_response(200)
        self.send_header('content-type', 'application/json')
        self.end_headers()
        self.wfile.write(body)

server2, base_url2 = run_stub(EmptyHandler)
try:
    call_api2 = lambda route, data=None, token=None, timeout=10: mod.api(route, data=data, token=token, timeout=timeout, base_url=base_url2)
    try:
        mod.attach_managed_qq(
            FakeProc(43210, exit_after=2), FakeProc(54321), 'tok-exit',
            call_api=call_api2,
            discovery_timeout=10.0, discovery_interval=0.02,
            load_attempts=3, load_retry_delay=0.02,
        )
        raise AssertionError('Expected RuntimeError on early QQ exit')
    except RuntimeError as err:
        assert 'exited' in str(err).lower(), str(err)
    assert counters['empty_gets'] <= 2, f"Expected fast abort on early QQ exit, got {counters['empty_gets']} polls"
finally:
    server2.shutdown()
    server2.server_close()

# 3. Exhausting /load retries raises RuntimeError cleanly
class AlwaysFailLoadHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args): pass
    def do_GET(self):
        body = json.dumps({'list': [{'pid': 43210, 'connected': False}]}).encode()
        self.send_response(200)
        self.send_header('content-type', 'application/json')
        self.end_headers()
        self.wfile.write(body)
    def do_POST(self):
        self.rfile.read(int(self.headers.get('content-length') or 0))
        counters['fail_loads'] += 1
        body = b'{"error":"still broken"}'
        self.send_response(500)
        self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

server3, base_url3 = run_stub(AlwaysFailLoadHandler)
try:
    call_api3 = lambda route, data=None, token=None, timeout=10: mod.api(route, data=data, token=token, timeout=timeout, base_url=base_url3)
    try:
        mod.attach_managed_qq(
            FakeProc(43210), FakeProc(54321), 'tok-fail',
            call_api=call_api3,
            discovery_timeout=5.0, discovery_interval=0.02,
            load_attempts=3, load_retry_delay=0.02,
        )
        raise AssertionError('Expected RuntimeError on retry exhaustion')
    except RuntimeError:
        pass
    assert counters['fail_loads'] == 3, f"Expected exactly 3 load attempts, got {counters['fail_loads']}"
finally:
    server3.shutdown()
    server3.server_close()

# 4. Discovery timeout raises cleanly when PID never appears
server4, base_url4 = run_stub(EmptyHandler)
try:
    call_api4 = lambda route, data=None, token=None, timeout=10: mod.api(route, data=data, token=token, timeout=timeout, base_url=base_url4)
    try:
        mod.attach_managed_qq(
            FakeProc(43210), FakeProc(54321), 'tok-timeout',
            call_api=call_api4,
            discovery_timeout=0.06, discovery_interval=0.02,
            load_attempts=3, load_retry_delay=0.02,
        )
        raise AssertionError('Expected RuntimeError on discovery timeout')
    except RuntimeError as err:
        assert 'discover' in str(err).lower(), str(err)
finally:
    server4.shutdown()
    server4.server_close()

print('R5 attach race tests passed')
`;
 const result=spawnSync('python3',['-B','-c',code,scriptPath,helperDir],{encoding:'utf8',timeout:15000});
 assert.equal(result.status,0,result.stdout+result.stderr);
});
