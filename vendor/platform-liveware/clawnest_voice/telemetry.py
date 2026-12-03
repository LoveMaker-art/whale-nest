"""Private, durable timing records. No transcripts, audio, URLs or credentials."""
import argparse
import json
import logging
import math
import os
from pathlib import Path
import re
import sqlite3
import time
import uuid

UUID = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
CALL = re.compile(r'^vs_[0-9a-f]{32}$')
TOKEN = re.compile(r'^[a-zA-Z0-9_.:-]{1,160}$')
STAGES = set(('navigation_started page_script_ready page_dom_ready page_loaded page_interactive page_visible '
              'profile_ready avatar_ready dial_clicked audio_context_ready microphone_requested microphone_ready '
              'microphone_stage socket_connecting socket_open session_admitted stream_ready microphone_calibrated '
              'runtime_ready call_ready startup_failed call_ended socket_closed reconnecting '
              'speech_started voice_ended speech_ended upload_finished asr_result turn_accepted first_text first_audio_received '
              'first_audio_played turn_completed turn_interrupted turn_failed page_hidden page_closed trace_overflow').split())
METRICS = set(('dns_ms connect_ms ttfb_ms download_ms dom_ms load_ms duration_ms characters bytes samples '
               'stage reason state hidden count dropped transport').split())
IDENTIFIERS = {'event_id', 'visit_id', 'attempt_id', 'call_id', 'client_turn_id', 'build_id'}


def trace_context(value):
    return {key: value[key] for key in ('visit_id', 'attempt_id')
            if isinstance(value.get(key), str) and UUID.fullmatch(value[key])}


class TelemetryStore:
    retention_days = 30
    max_events = 200000

    def __init__(self, path, *, readonly=False):
        self.path = Path(path)
        self.readonly = readonly
        if readonly:
            self.db = sqlite3.connect(self.path.as_uri() + '?mode=ro', uri=True, timeout=5)
        else:
            self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            if self.path.is_symlink():
                raise ValueError('telemetry database must not be a symlink')
            self.db = sqlite3.connect(self.path, timeout=5)
            os.chmod(self.path, 0o600)
            self.db.execute('PRAGMA journal_mode=WAL')
            self.db.execute('PRAGMA synchronous=FULL')
            self.db.executescript('''
                CREATE TABLE IF NOT EXISTS events (
                    seq INTEGER PRIMARY KEY, event_id TEXT UNIQUE NOT NULL, received_ms REAL NOT NULL,
                    source TEXT NOT NULL, visit_id TEXT, attempt_id TEXT, call_id TEXT,
                    client_turn_id TEXT, stage TEXT NOT NULL, data TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS events_visit ON events(visit_id,seq);
                CREATE INDEX IF NOT EXISTS events_call ON events(call_id,seq);
                CREATE TABLE IF NOT EXISTS bindings (call_id TEXT PRIMARY KEY, visit_id TEXT, attempt_id TEXT);
            ''')
            self._prune()
        self.writes = 0

    def _prune(self):
        with self.db:
            self.db.execute('DELETE FROM events WHERE received_ms < ?', (time.time()*1000-self.retention_days*86400000,))
            self.db.execute('DELETE FROM events WHERE seq <= COALESCE((SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET ?),-1)', (self.max_events,))
            self.db.execute('DELETE FROM bindings WHERE call_id NOT IN (SELECT call_id FROM events WHERE call_id IS NOT NULL)')

    def _insert(self, event, source):
        self.db.execute('INSERT OR IGNORE INTO events(event_id,received_ms,source,visit_id,attempt_id,call_id,client_turn_id,stage,data) VALUES(?,?,?,?,?,?,?,?,?)',
                        (event['event_id'], time.time()*1000, source, event.get('visit_id'), event.get('attempt_id'),
                         event.get('call_id'), event.get('client_turn_id'), event['stage'], json.dumps(event, separators=(',', ':'))))

    @staticmethod
    def validate(event):
        allowed = IDENTIFIERS | {'stage', 'utc_ms', 'ms', 'duration_ms', 'metrics'}
        if (not isinstance(event, dict) or set(event)-allowed or
                not {'event_id','visit_id','build_id','stage','utc_ms','ms'} <= set(event) or
                not isinstance(event['stage'],str) or event['stage'] not in STAGES):
            raise ValueError('invalid timing event')
        for key in ('event_id', 'visit_id', 'attempt_id'):
            if key in event and (not isinstance(event[key], str) or not UUID.fullmatch(event[key])):
                raise ValueError('invalid trace identifier')
        if not isinstance(event['build_id'], str) or not re.fullmatch('[0-9a-f]{12}', event['build_id']):
            raise ValueError('invalid build identifier')
        for key, pattern in (('call_id', CALL), ('client_turn_id', TOKEN)):
            if key in event and (not isinstance(event[key], str) or not pattern.fullmatch(event[key])):
                raise ValueError('invalid call identifier')
        for key in ('utc_ms', 'ms', 'duration_ms'):
            if key in event and (type(event[key]) not in (int,float) or not math.isfinite(event[key]) or not 0 <= event[key] < 2**53):
                raise ValueError('invalid timing value')
        metrics = event.get('metrics', {})
        if not isinstance(metrics, dict) or set(metrics)-METRICS or any(type(v) not in (int,float) or not math.isfinite(v) or not -1 <= v <= 1e12 for v in metrics.values()):
            raise ValueError('invalid timing metrics')

    def record_client(self, packet):
        if (not isinstance(packet, dict) or set(packet) != {'version','events'} or packet['version'] != 3 or
                not isinstance(packet['events'], list) or not 1 <= len(packet['events']) <= 64):
            raise ValueError('invalid trace batch')
        for event in packet['events']:
            self.validate(event)
        with self.db:
            for event in packet['events']:
                self._insert(event, 'client')
        self.writes += len(packet['events'])
        if self.writes >= 256:
            self._prune()
            self.writes = 0

    def bind(self, call_id, client):
        context = trace_context(client)
        if not CALL.fullmatch(call_id) or not context.get('visit_id'):
            return
        with self.db:
            self.db.execute('INSERT OR IGNORE INTO bindings VALUES(?,?,?)',
                            (call_id, context['visit_id'], context.get('attempt_id')))

    def server(self, stage, *, call_id='', client_turn_id='', visit_id=None, **values):
        context = {}
        if CALL.fullmatch(call_id or ''):
            row = self.db.execute('SELECT visit_id,attempt_id FROM bindings WHERE call_id=?', (call_id,)).fetchone()
            if row:
                context.update(dict(visit_id=row[0], attempt_id=row[1]))
            context['call_id'] = call_id
        if visit_id and UUID.fullmatch(visit_id):
            context['visit_id'] = visit_id
        if client_turn_id and TOKEN.fullmatch(client_turn_id):
            context['client_turn_id'] = client_turn_id
        native_turn = values.pop('turn', None)
        if isinstance(native_turn,str) and TOKEN.fullmatch(native_turn):
            context['native_turn_id'] = native_turn
        safe = {}
        for key, value in values.items():
            if type(value) in (int,float) and math.isfinite(value):
                safe[key] = value
            elif key in ('phase','reason','outcome','error','status','action') and isinstance(value,str) and TOKEN.fullmatch(value):
                safe[key] = value
        event = dict(event_id=str(uuid.uuid4()), utc_ms=time.time()*1000, stage=stage, **context, metrics=safe)
        with self.db:
            self._insert(event, 'server')
        self.writes += 1
        if self.writes >= 256:
            self._prune()
            self.writes = 0

    def events(self, visit_id):
        return [dict(json.loads(row[0]), source=row[1], received_ms=row[2]) for row in
                self.db.execute('SELECT data,source,received_ms FROM events WHERE visit_id=? ORDER BY seq', (visit_id,))]

    def report(self, limit=10, visit_id=None, call_id=None, raw=False):
        where, args = 'visit_id IS NOT NULL', []
        if visit_id:
            where += ' AND visit_id=?'; args.append(visit_id)
        if call_id:
            where += ' AND visit_id IN (SELECT visit_id FROM events WHERE call_id=?)'; args.append(call_id)
        visits = [r[0] for r in self.db.execute('SELECT visit_id FROM events WHERE '+where+' GROUP BY visit_id ORDER BY MAX(seq) DESC LIMIT ?', (*args, limit))]
        result = dict(schema=1, retention_days=self.retention_days, max_events=self.max_events,
                      measurement_origin='browser navigation, not the host app click before navigation', visits=[])
        def first(events, stage):
            return next((e for e in events if e['source']=='client' and e['stage']==stage), None)
        def duration(events, start, end):
            a,b=first(events,start),first(events,end)
            return round(b['ms']-a['ms'],3) if a and b and b['ms']>=a['ms'] else None
        for visit in visits:
            events=self.events(visit)
            view=dict(visit_id=visit, page_load_ms=duration(events,'navigation_started','page_loaded'),
                      opened_at_ms=(first(events,'navigation_started') or {}).get('utc_ms'),
                      page_interactive_ms=duration(events,'navigation_started','page_interactive'),
                      page_avatar_ms=duration(events,'navigation_started','avatar_ready'), attempts=[])
            attempts=list(dict.fromkeys(e['attempt_id'] for e in events if e.get('attempt_id')))
            for attempt in attempts:
                subset=[e for e in events if e.get('attempt_id')==attempt]
                item=dict(attempt_id=attempt, call_ids=list(dict.fromkeys(e['call_id'] for e in subset if e.get('call_id'))),
                          dial_at_ms=(first(subset,'dial_clicked') or {}).get('utc_ms'),
                          dial_to_ready_ms=duration(subset,'dial_clicked','call_ready'),
                          dial_to_microphone_ms=duration(subset,'dial_clicked','microphone_ready'),
                          dial_to_connection_ms=duration(subset,'dial_clicked','session_admitted'),
                          outcome='ready' if first(subset,'call_ready') else 'failed' if first(subset,'startup_failed') else 'incomplete', turns=[])
                for turn in dict.fromkeys(e['client_turn_id'] for e in subset if e.get('client_turn_id')):
                    rows=[e for e in subset if e.get('client_turn_id')==turn]
                    timings={}
                    for e in rows:
                        if e['source']=='server' and e['stage']=='latency': timings.update(e.get('metrics',{}))
                    item['turns'].append(dict(client_turn_id=turn,
                        speech_end_at_ms=(first(rows,'speech_ended') or {}).get('utc_ms'),
                        voice_end_at_ms=(first(rows,'voice_ended') or {}).get('utc_ms'),
                        silence_detection_ms=duration(rows,'voice_ended','speech_ended'),
                        voice_end_to_text_ms=duration(rows,'voice_ended','first_text'),
                        voice_end_to_audio_ms=duration(rows,'voice_ended','first_audio_played'),
                        speech_end_to_text_ms=duration(rows,'speech_ended','first_text'),
                        speech_end_to_audio_ms=duration(rows,'speech_ended','first_audio_played'),
                        speech_end_to_audio_received_ms=duration(rows,'speech_ended','first_audio_received'),
                        speech_end_to_completion_ms=duration(rows,'speech_ended','turn_completed'),
                        outcome='completed' if first(rows,'turn_completed') else 'interrupted' if first(rows,'turn_interrupted') else 'failed' if first(rows,'turn_failed') else 'incomplete',
                        server_timings=timings))
                view['attempts'].append(item)
            if raw: view['events']=events
            result['visits'].append(view)
        return result

    def close(self):
        self.db.close()


class TraceHandler(logging.Handler):
    def __init__(self, store):
        super().__init__(logging.INFO)
        self.store = store

    def emit(self, record):
        try:
            data=json.loads(record.getMessage())
            stage=data.pop('code', None)
            if not isinstance(stage,str) or not TOKEN.fullmatch(stage): return
            if stage in ('downstream_frame','downstream_pacing','ws_frame_header','plugin_delta','text_sent') or stage=='control' and data.get('control') in ('ping','client_debug'): return
            self.store.server(stage, call_id=data.pop('session',''), client_turn_id=data.pop('client_turn_id',''), **data)
        except (ValueError,TypeError):
            return
        except Exception:
            logging.getLogger('voice').warning('voice_telemetry_write_failed')


if __name__ == '__main__':
    parser=argparse.ArgumentParser(description='Read persisted call timings without model or platform requests')
    parser.add_argument('--database', required=True)
    parser.add_argument('--limit', type=int, default=10)
    parser.add_argument('--visit'); parser.add_argument('--call'); parser.add_argument('--raw', action='store_true')
    args=parser.parse_args()
    if not 1<=args.limit<=100: parser.error('limit must be 1..100')
    store=TelemetryStore(Path(args.database).resolve(),readonly=True)
    try: print(json.dumps(store.report(args.limit,args.visit,args.call,args.raw),ensure_ascii=False,indent=2))
    finally: store.close()
