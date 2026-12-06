"""Start the platform gateway under the DSH plugin lifecycle."""
import asyncio
import json
import logging
import os
import signal
import sys
import time
from dataclasses import replace
from pathlib import Path

from .config import Config
from .gateway import Manager
from .quota import QuotaStore
from .serve import Server
from .upstream import Hub, Plugin, VoiceError, StreamingTranscriber
from .telemetry import TelemetryStore, TraceHandler


class DshVoiceManager(Manager):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.hub_base = ''
        self.hub_key = ''
        self.data_dir = None
        self._last_prewarm = float('-inf')
        self._prewarm_task = None
        self._cached_profile = None

    def cached_profile(self):
        return self._cached_profile

    def cached_pending_invite(self):
        if self.data_dir is None:
            return None
        try:
            invite_file = Path(self.data_dir).parent / 'proactive-call.json'
            if not invite_file.is_file():
                return None
            raw = json.loads(invite_file.read_text('utf-8'))
            pending = raw.get('pending') if isinstance(raw, dict) else None
            if not isinstance(pending, dict) or pending.get('status') != 'pending':
                return None
            expires_at = pending.get('expiresAt')
            if not isinstance(expires_at, (int, float)) or time.time() * 1000 > expires_at:
                return None
            return {
                'id': str(pending.get('id') or ''),
                'preview': str(pending.get('preview') or pending.get('memo') or '')[:120],
                'createdAt': pending.get('createdAt'),
                'expiresAt': expires_at,
            }
        except (OSError, ValueError, TypeError):
            return None

    async def notices(self, after=0):
        try:
            since = int(after) if isinstance(after, (int, float)) and after > 0 else 0
            async with self.plugin.http.request('GET', f'/voice/v1/notices?after={since}', self.plugin.headers()) as response:
                if response.status == 200:
                    data = await response.json()
                    if isinstance(data, dict):
                        return data
        except (VoiceError, OSError, TimeoutError, ValueError):
            pass
        return {'activeCall': bool(self.sessions), 'notices': [], 'pendingInvite': None if self.sessions else self.cached_pending_invite()}

    async def dismiss_invite(self):
        try:
            async with self.plugin.http.request('POST', '/voice/v1/invite/dismiss', self.plugin.headers(), b'{}') as response:
                if response.status == 200:
                    data = await response.json()
                    if isinstance(data, dict):
                        return data
        except (VoiceError, OSError, TimeoutError, ValueError):
            pass
        return {'dismissed': False}

    async def _run_prewarm(self):
        try:
            await self.plugin.prewarm()
        except Exception:
            pass
        await self.profile()

    def prewarm(self):
        now = time.monotonic()
        if self._prewarm_task and not self._prewarm_task.done():
            return
        if now - self._last_prewarm < 3.0:
            return
        self._last_prewarm = now
        self._prewarm_task = asyncio.create_task(self._run_prewarm())

    async def profile(self):
        try:
            async with self.plugin.http.request('GET', '/voice/v1/profile', self.plugin.headers()) as response:
                if response.status == 200:
                    data = await response.json()
                    if isinstance(data, dict) and (data.get('name') or data.get('avatar')):
                        self._cached_profile = data
                    return data
        except (VoiceError, OSError, TimeoutError):
            pass
        return self._cached_profile or {}

    async def prepare(self, session):
        started = time.monotonic()
        self.telemetry.server('runtime_prepare_started', call_id=session.id)
        try:
            prep = await self.plugin.prepare_call(session.id)
            self.telemetry.server('runtime_ready', call_id=session.id,
                                  duration_ms=round((time.monotonic()-started)*1000,3))
            if not session.closed:
                invite = prep.get('opening_invite') if isinstance(prep, dict) else None
                has_opening = isinstance(invite, dict)
                await session.emit(dict(type='call_ready', session_id=session.id, opening_invite=has_opening))
                session.call_ready = True
                session.silence_anchor = self.clock()
                if has_opening:
                    raw_id = str(invite.get('id') or 'open')[-16:]
                    clean_id = ''.join(c for c in raw_id if c.isalnum() or c in '-_') or 'open'
                    await session.start_proactive_turn(
                        'opening_invite',
                        f'proactive_open_{clean_id}',
                        memo=str(invite.get('memo') or ''),
                        message=str(invite.get('message') or ''),
                    )
        except VoiceError as error:
            self.telemetry.server('runtime_prepare_failed', call_id=session.id, error=error.code,
                                  duration_ms=round((time.monotonic()-started)*1000,3))
            if error.code in ('chat_session_not_started', 'chat_session_not_observed',
                              'chat_session_unavailable', 'session_changed'):
                await session.error(error)
            else:
                session.call_ready = True
                session.silence_anchor = self.clock()
                logging.getLogger('voice').warning('voice_session_prepare_unavailable')
        except (OSError, TimeoutError):
            self.telemetry.server('runtime_prepare_failed', call_id=session.id, error='transport',
                                  duration_ms=round((time.monotonic()-started)*1000,3))
            session.call_ready = True
            session.silence_anchor = self.clock()
            # The first utterance can still prepare through the same bridge.
            logging.getLogger('voice').warning('voice_session_prepare_unavailable')

    async def open(self, *args, **kwargs):
        # Admission pins the companion's current voice for the whole call.
        if not self.sessions:
            async with self.plugin.http.request('GET', '/voice/v1/settings', self.plugin.headers()) as response:
                if response.status != 200:
                    raise VoiceError('voice_settings_unavailable', 503)
                settings = await response.json()
            config = replace(self.config, tts_voice=settings['voice'])
            config.validate()
            self.tts = Hub(self.hub_base, self.hub_key, config)
        session = await super().open(*args, **kwargs)
        session.call_ready = False
        session.dsh_prepare = asyncio.create_task(self.prepare(session))
        return session

    async def close(self):
        if self._prewarm_task and not self._prewarm_task.done():
            self._prewarm_task.cancel()
            await asyncio.gather(self._prewarm_task, return_exceptions=True)
        preparing = [session.dsh_prepare for session in self.sessions.values()]
        await super().close()
        if preparing:
            await asyncio.gather(*preparing, return_exceptions=True)


async def main(settings):
    stt_mode = settings.get('stt_mode') if settings.get('stt_mode') in ('stream', 'batch') else 'stream'
    timing_overrides = {}
    if isinstance(settings.get('silence_nudge_seconds'), (int, float)):
        timing_overrides['silence_nudge_seconds'] = settings['silence_nudge_seconds']
    if isinstance(settings.get('muted_idle_seconds'), (int, float)):
        timing_overrides['muted_idle_seconds'] = settings['muted_idle_seconds']
    if isinstance(settings.get('idle_seconds'), (int, float)):
        timing_overrides['idle_seconds'] = settings['idle_seconds']
    config = Config(port=settings['port'] or 8897, stt_model=settings['asr_model'],
                    stt_mode=stt_mode,
                    tts_model=settings['tts_model'], tts_voice=settings['voice'],
                    tts_sample_rate=settings['sample_rate'], tts_mode='http',
                    max_sessions=1, diagnostic_enabled=False, **timing_overrides)
    config.validate()
    path = Path(settings['data_dir'])
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    quota = QuotaStore(path / 'quota.sqlite3', config.friend_daily_seconds)
    os.chmod(path / 'quota.sqlite3', 0o600)
    hub = Hub(settings['base'], settings['key'], config)
    stt = StreamingTranscriber(hub) if config.stt_mode == 'stream' else hub
    plugin = Plugin(settings['bridge'], lambda: settings['secret'],
                    config.request_timeout, config.plugin_events_gap_seconds)
    manager = DshVoiceManager(config, settings['owner'], stt, hub, plugin, quota)
    manager.data_dir = path
    manager.telemetry = TelemetryStore(path / 'telemetry.sqlite3')
    voice_log = logging.getLogger('voice')
    handler = TraceHandler(manager.telemetry)
    voice_log.setLevel(logging.INFO)
    voice_log.propagate = False
    console = logging.StreamHandler(sys.stderr)
    console.setLevel(logging.WARNING)
    console.setFormatter(logging.Formatter('%(asctime)s %(levelname)s %(message)s'))
    voice_log.addHandler(handler); voice_log.addHandler(console)
    manager.hub_base = settings['base']
    manager.hub_key = settings['key']
    server = Server(manager, public_origin=settings['public_origin'],
                    default_avatar=Path(settings['default_avatar']).read_bytes())
    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        asyncio.get_running_loop().add_signal_handler(sig, stop.set)
    try:
        port = await server.start(settings['port'])
        if settings['port'] and port != config.port:
            raise RuntimeError('Configured voice gateway port is already in use')
        # Warm cached profile & DSH bridge right after startup so the very first
        # page open already embeds name + avatar with zero secondary round-trip.
        async def startup_warm():
            for wait in (0.5, 2.5, 5.0, 8.0, 12.0, 15.0, 20.0):
                await asyncio.sleep(wait)
                if stop.is_set():
                    return
                prof = await manager.profile()
                if isinstance(prof, dict) and (prof.get('name') or prof.get('avatar')) and not prof.get('pending'):
                    return
        warm_task = asyncio.create_task(startup_warm())
        print(json.dumps({'ready': True, 'port': port}), flush=True)
        await stop.wait()
        warm_task.cancel()
        await asyncio.gather(warm_task, return_exceptions=True)
    finally:
        await server.close()
        quota.close()
        voice_log.removeHandler(handler); voice_log.removeHandler(console)
        manager.telemetry.close()


if __name__ == '__main__':
    logging.basicConfig(level=logging.WARNING)
    if sys.version_info < (3, 11):
        sys.exit('ClawNest Voice requires Python 3.11 or later')
    asyncio.run(main(json.load(sys.stdin)))
