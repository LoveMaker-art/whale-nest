/* Numeric-only phone telemetry. Never accept exception messages or media data. */
(function (root) {
  'use strict';
  const kinds = ['ws_open', 'ws_error', 'ws_close', 'message', 'send', 'context', 'track_mute',
    'track_unmute', 'track_ended', 'settings', 'visibility', 'pagehide', 'freeze', 'resume',
    'online', 'offline', 'connection', 'play_start', 'underrun', 'play_end', 'error', 'longtask', 'timing'];
  const fields = ['code', 'reason', 'reason_length', 'clean', 'ready', 'type', 'count', 'buffered',
    'state', 'rate', 'channels', 'echo', 'noise', 'agc', 'muted', 'hidden', 'duration', 'downlink',
    'rtt', 'save', 'online', 'samples', 't_vad_start', 't_vad_end', 't_last_frame_sent', 't_first_audio_played'];
  const storageKey = 'clawchat.voice.events.pending';
  const failureKey = 'clawchat.voice.failures.v2';
  const failureFields = ['snapshot_id', 'utc', 'build_id', 'protocol_version', 'transport', 'close_code',
    'ready', 'bytes', 'frames', 'playback_error', 'context'];
  function cleanFailure(value) {
    if (!value || !failureFields.every(k => Number.isSafeInteger(value[k]) && value[k] >= 0) ||
        !Array.isArray(value.events)) return null;
    const clean = Object.fromEntries(failureFields.map(k => [k, value[k]]));
    clean.events = value.events.slice(-20).flatMap(e => {
      if (!e || !Number.isInteger(e.event) || e.event < 1 || e.event > kinds.length ||
          !Number.isFinite(e.utc) || !Number.isFinite(e.ms)) return [];
      const event = {utc: e.utc, ms: e.ms, event: e.event};
      for (const k of fields) if (typeof e[k] === 'number' && Number.isFinite(e[k]) && e[k] >= -1 && e[k] <= 1e12) event[k] = e[k];
      return [event];
    });
    return clean;
  }
  const state = value => ({running: 1, suspended: 2, interrupted: 3, closed: 4, live: 5, ended: 6})[value] || 0;
  const reason = value => ({ended: 1, idle: 2, session_limit: 3, quota_exceeded: 4, preempted: 5, disconnected: 6, shutdown: 7})[value] || 0;
  const messageType = value => ['session', 'error', 'info', 'session_end', 'clear', 'transcript', 'turn', 'subtitle',
    'segment_start', 'audio', 'segment_end', 'tts_done', 'turn_complete', 'debug', 'pong', 'binary',
    'sse_ready', 'diagnostic_binary', 'diagnostic_started', 'diagnostic_done', 'diagnostic_summary_ack', 'downstream_transport'].indexOf(value) + 1;
  class Recorder {
    constructor({now = () => Date.now(), perf = () => performance.now(), storage, fetcher, beacon, url = 'phone-events', limit = 300} = {}) {
      Object.assign(this, {now, perf, storage, fetcher, beacon, url, limit});
      this.events = []; this.owner = false; this.counts = new Map();
      this.failures = []; this.failureSeq = 0;
      try {
        const stored = JSON.parse(this.storage?.getItem(failureKey) || '[]');
        if (Array.isArray(stored)) this.failures = stored.map(cleanFailure).filter(Boolean).slice(-4);
      } catch (_) {}
    }
    add(kind, data = {}) {
      const type = kinds.indexOf(kind) + 1;
      if (!type) return;
      const entry = {utc: this.now(), ms: this.perf(), event: type};
      for (const key of fields) {
        const value = data[key];
        if (typeof value === 'number' && Number.isFinite(value) && value >= -1 && value <= 1e12) entry[key] = value;
      }
      this.events.push(entry);
      if (this.events.length > this.limit) this.events.splice(0, this.events.length - this.limit);
    }
    message(type) {
      const id = messageType(type), count = (this.counts.get(id) || 0) + 1;
      this.counts.set(id, count); this.add('message', {type: id, count});
    }
    snapshot() { return {version: 1, events: this.events.map(e => ({...e}))}; }
    save(value) { try { this.storage?.setItem(storageKey, JSON.stringify(value)); } catch (_) {} }
    async upload(value) {
      if (!value) value = this.snapshot();
      // Persisted storage can be edited independently of this module.
      value = {version: 1, events: (Array.isArray(value.events) ? value.events : []).slice(-this.limit).flatMap(e => {
        if (!e || !Number.isInteger(e.event) || e.event < 1 || e.event > kinds.length ||
            !Number.isFinite(e.utc) || !Number.isFinite(e.ms)) return [];
        const clean = {utc: e.utc, ms: e.ms, event: e.event};
        for (const key of fields) if (typeof e[key] === 'number' && Number.isFinite(e[key]) && e[key] >= -1 && e[key] <= 1e12) clean[key] = e[key];
        return [clean];
      })};
      this.save(value);
      if (!this.owner) return false;
      const body = JSON.stringify(value);
      try {
        if (this.fetcher) {
          const response = await this.fetcher(this.url, {method: 'POST', credentials: 'same-origin',
            headers: {'Content-Type': 'application/json'}, body, keepalive: true});
          if (response.ok) {
            try { if (this.storage?.getItem(storageKey) === body) this.storage.removeItem(storageKey); } catch (_) {}
            return true;
          }
        }
      } catch (_) {}
      try { this.beacon?.(this.url, body); } catch (_) {}
      // Beacon has no acknowledgement: retain the snapshot for the next session.
      return false;
    }
    saveFailures() {
      try {
        if (this.failures.length) this.storage?.setItem(failureKey, JSON.stringify(this.failures));
        else this.storage?.removeItem(failureKey);
      } catch (_) {}
    }
    captureFailure(data) {
      const snapshot = cleanFailure({...data, snapshot_id: this.now() * 1000 + this.failureSeq++ % 1000,
        utc: this.now(), events: this.events.slice(-20)});
      if (!snapshot) return false;
      this.failures.push(snapshot); this.failures = this.failures.slice(-4); this.saveFailures();
      return this.uploadFailures();
    }
    async uploadFailures() {
      if (!this.owner || !this.failures.length) return false;
      const pending = this.failures.slice(), body = JSON.stringify({version: 2, snapshots: pending});
      try {
        const response = await this.fetcher?.(this.url, {method: 'POST', credentials: 'same-origin',
          headers: {'Content-Type': 'application/json'}, body, keepalive: true});
        if (response?.ok) {
          const ids = new Set(pending.map(s => s.snapshot_id));
          this.failures = this.failures.filter(s => !ids.has(s.snapshot_id)); this.saveFailures(); return true;
        }
      } catch (_) {}
      try { this.beacon?.(this.url, body); } catch (_) {}
      return false;
    }
    async start(owner) {
      this.owner = owner;
      if (!owner) return;
      try {
        const stored = JSON.parse(this.storage?.getItem(failureKey) || '[]');
        if (Array.isArray(stored)) this.failures = [...stored, ...this.failures].map(cleanFailure).filter(Boolean)
          .filter((s, i, all) => all.findIndex(v => v.snapshot_id === s.snapshot_id) === i).slice(-4);
      } catch (_) {}
      await this.uploadFailures();
      let pending;
      try { pending = JSON.parse(this.storage?.getItem(storageKey) || 'null'); } catch (_) {}
      if (pending && pending.version === 1 && Array.isArray(pending.events)) await this.upload(pending);
    }
    failure(kind, data) { this.add(kind, data); return this.upload(); }
    text() { return this.events.map(e => new Date(e.utc).toISOString() + ' ' + JSON.stringify(e)).join('\n') + '\n' + JSON.stringify({failures: this.failures}); }
  }
  // Critical milestones have a separate durable outbox; noisy numeric samples
  // cannot evict the beginning of a page or a call from the 300-entry ring.
  const traceKey = 'clawchat.voice.timings.pending.v1';
  const traceStages = new Set(('navigation_started page_script_ready page_dom_ready page_loaded page_interactive page_visible '
    +'profile_ready avatar_ready dial_clicked audio_context_ready microphone_requested microphone_ready microphone_stage '
    +'socket_connecting socket_open session_admitted stream_ready microphone_calibrated runtime_ready call_ready startup_failed '
    +'call_ended socket_closed reconnecting speech_started voice_ended speech_ended upload_finished asr_result turn_accepted first_text '
    +'first_audio_received first_audio_played turn_completed turn_interrupted turn_failed page_hidden page_closed trace_overflow').split(' '));
  const traceMetrics = new Set(('dns_ms connect_ms ttfb_ms download_ms dom_ms load_ms duration_ms characters bytes samples '
    +'stage reason state hidden count dropped transport').split(' '));
  const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
  function validTrace(e) {
    if (!e || !uuid(e.event_id) || !uuid(e.visit_id) || !traceStages.has(e.stage) ||
        !/^[0-9a-f]{12}$/.test(e.build_id) || !Number.isFinite(e.utc_ms) || !Number.isFinite(e.ms)) return false;
    const allowed = new Set(['event_id','visit_id','build_id','stage','utc_ms','ms','attempt_id','call_id','client_turn_id','duration_ms','metrics']);
    if (Object.keys(e).some(k => !allowed.has(k))) return false;
    if (e.attempt_id !== undefined && !uuid(e.attempt_id) || e.call_id !== undefined && !/^vs_[0-9a-f]{32}$/.test(e.call_id) ||
        e.client_turn_id !== undefined && !/^[a-zA-Z0-9_.:-]{1,160}$/.test(e.client_turn_id)) return false;
    return !e.metrics || typeof e.metrics === 'object' && !Array.isArray(e.metrics) &&
      Object.entries(e.metrics).every(([k,v]) => traceMetrics.has(k) && typeof v === 'number' && Number.isFinite(v) && v >= -1 && v <= 1e12);
  }
  class Trace {
    constructor({storage,fetcher,beacon,url='phone-events',visitId,buildId='000000000000',now=()=>Date.now(),perf=()=>performance.now()}={}) {
      Object.assign(this,{storage,fetcher,beacon,url,now,perf,buildId});
      this.visitId=uuid(visitId)?visitId:crypto.randomUUID(); this.ids={};this.pending=[];this.dropped=0;
      this.onceKeys=new Set();this.retryMs=1000;
      try {const old=JSON.parse(storage?.getItem(traceKey)||'[]');if(Array.isArray(old))this.pending=old.filter(validTrace).slice(-2048);}catch(_){}
      try {const n=Number(storage?.getItem(traceKey+'.dropped'));if(Number.isSafeInteger(n)&&n>0)this.dropped=n;}catch(_){}
      if(this.pending.length)this.schedule(0);
    }
    context(){return {visit_id:this.visitId,...this.ids};}
    save(){try{if(this.pending.length)this.storage?.setItem(traceKey,JSON.stringify(this.pending));else this.storage?.removeItem(traceKey);
      if(this.dropped)this.storage?.setItem(traceKey+'.dropped',String(this.dropped));else this.storage?.removeItem(traceKey+'.dropped');}catch(_){} }
    schedule(ms=100){
      if(this.timer)return;
      this.timer=setTimeout(()=>{this.timer=null;void this.flush();},ms);
      this.timer?.unref?.();
    }
    mark(stage,metrics={},ids={},at=this.perf()){
      if(!traceStages.has(stage))return;
      const clean={};for(const [k,v] of Object.entries(metrics))if(traceMetrics.has(k)&&typeof v==='number'&&Number.isFinite(v)&&v>=-1&&v<=1e12)clean[k]=v;
      const e={event_id:crypto.randomUUID(),visit_id:this.visitId,build_id:this.buildId,stage,
        utc_ms:this.now()-(this.perf()-at),ms:at,...this.ids,...ids,...(Object.keys(clean).length?{metrics:clean}:{})};
      if(!validTrace(e))return;
      if(this.pending.length>=2048){this.pending.shift();this.dropped++;}
      this.pending.push(e);this.save();this.schedule();return e;
    }
    once(stage,metrics={},ids={}){
      const key=[this.ids.attempt_id,ids.client_turn_id,stage].join(':');
      if(this.onceKeys.has(key))return;
      this.onceKeys.add(key);return this.mark(stage,metrics,ids);
    }
    beginAttempt(){
      this.ids={attempt_id:crypto.randomUUID()};this.onceKeys.clear();this.mark('dial_clicked');return this.ids.attempt_id;
    }
    admitted(callId){if(/^vs_[0-9a-f]{32}$/.test(callId))this.ids.call_id=callId;this.mark('session_admitted');}
    async flush(){
      if(this.flight)return this.flight;
      if(!this.fetcher||!this.pending.length)return false;
      if(this.timer){clearTimeout(this.timer);this.timer=null;}
      const batch=this.pending.slice(0,32),body=JSON.stringify({version:3,events:batch});
      this.flight=(async()=>{
        try{
          const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),8000);timer?.unref?.();
          let response;try{response=await this.fetcher(this.url,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body,keepalive:true,signal:controller.signal});}finally{clearTimeout(timer);}
          if(!response?.ok)throw Error('timing receipt missing');
          const ack=new Set(batch.map(e=>e.event_id));this.pending=this.pending.filter(e=>!ack.has(e.event_id));this.save();this.retryMs=1000;
          if(this.dropped){const n=this.dropped;this.dropped=0;this.mark('trace_overflow',{dropped:n});}
          return true;
        }catch(_){this.retryMs=Math.min(30000,this.retryMs*2);return false;}
      })();
      try{return await this.flight;}finally{this.flight=null;if(this.pending.length)this.schedule(this.retryMs);}
    }
    leave(){
      this.save();
      if(this.pending.length)try{this.beacon?.(this.url,JSON.stringify({version:3,events:this.pending.slice(0,32)}));}catch(_){}
      // Beacon is not an acknowledgement; the next page replays these same IDs.
      void this.flush();
    }
  }
  const api = {Recorder, Trace, kinds, fields, state, reason, messageType};
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoiceRecorder = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
