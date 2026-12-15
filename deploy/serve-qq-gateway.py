#!/usr/bin/env python3
"""Run the separately provisioned SnowLuma/QQ desktop on the test instance.

No QQ business logic or account linking lives here. All endpoints stay on
loopback; the existing companion owns account verification and messages.
"""
import sys
sys.dont_write_bytecode = True

from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import resource
import secrets
import signal
import socket
import subprocess
import time
import traceback
import urllib.request
from qq_gateway_lifecycle import group_alive, leader_alive, stop_desktop
from qq_login_window import QQLoginWindow, login_window_due
from qq_gateway_memory import GatewayMemory, process_memory

API_FAILURE_THRESHOLD = 5
API_BACKOFF_BASE = 1.0
API_BACKOFF_MAX = 8.0
STARTUP_REFRESH_INTERVAL = 30.0
QQ_DISCOVERY_TIMEOUT = 20.0
QQ_DISCOVERY_INTERVAL = 0.5
QQ_LOAD_ATTEMPTS = 4
QQ_LOAD_RETRY_DELAY = 1.5

base = Path.home() / '.local/share/whale-nest/qq-gateways'
snow = base / 'snowluma-v2.4.2'
deps = base / 'desktop-deps'
root = deps / 'root'
login = snow / 'login'
children = []
named_children = {}
stopping = False
closing = False
stop_signal = None
env = {}


class StopRequested(BaseException):
    pass


class ResourceStop(Exception):
    pass


def read(path):
    return json.loads(path.read_text())


def save(path, value):
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(json.dumps(value))
    temporary.replace(path)


def _write_private_text(path, text):
    temporary = path.with_suffix(path.suffix + '.tmp')
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            os.fchmod(handle.fileno(), 0o600)
            handle.write(text)
    except BaseException:
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    temporary.replace(path)


def _write_private_json(path, value):
    _write_private_text(path, json.dumps(value, indent=2) + '\n')


def _ensure_private_dir(path):
    path.mkdir(parents=True, mode=0o700, exist_ok=True)
    os.chmod(path, 0o700)


def ensure_managed_qq_bootstrap(snow_dir, home_dir=None):
    """Idempotently bootstrap SnowLuma config and per-clone secrets on a fresh clone."""
    snow_path = Path(snow_dir)
    home_path = Path.home() if home_dir is None else Path(home_dir)
    snow_path.mkdir(parents=True, mode=0o700, exist_ok=True)

    secrets_dir = snow_path / 'connection-secrets'
    config_dir = snow_path / 'config'
    _ensure_private_dir(secrets_dir)
    _ensure_private_dir(config_dir)

    # a) managed-desktop.json
    managed_desktop_path = snow_path / 'managed-desktop.json'
    if not managed_desktop_path.exists():
        _write_private_json(managed_desktop_path, {'profile': str(home_path / '.config/QQ')})

    # b) operator-credentials.json & connection-secrets/* (reuse existing credentials without overwriting)
    operator_creds_path = snow_path / 'operator-credentials.json'
    console_pw_path = secrets_dir / 'console-password'

    existing_op_pw = None
    if operator_creds_path.exists():
        try:
            op_data = json.loads(operator_creds_path.read_text(encoding='utf-8'))
            if isinstance(op_data, dict) and isinstance(op_data.get('webuiPassword'), str) and op_data['webuiPassword']:
                existing_op_pw = op_data['webuiPassword']
        except (OSError, ValueError):
            pass

    existing_console_pw = None
    if console_pw_path.exists():
        try:
            raw_pw = console_pw_path.read_text(encoding='utf-8').strip()
            if raw_pw:
                existing_console_pw = raw_pw
        except OSError:
            pass

    webui_password = existing_op_pw or existing_console_pw or (secrets.token_urlsafe(24) + 'Aa1!')
    if not operator_creds_path.exists():
        _write_private_json(operator_creds_path, {'webuiPassword': webui_password})
    if not console_pw_path.exists():
        _write_private_text(console_pw_path, webui_password)

    onebot_path = config_dir / 'onebot.json'
    existing_onebot = None
    if onebot_path.exists():
        try:
            parsed_ob = json.loads(onebot_path.read_text(encoding='utf-8'))
            if isinstance(parsed_ob, dict):
                existing_onebot = parsed_ob
        except (OSError, ValueError):
            pass

    def _extract_onebot_token(kind):
        if not existing_onebot:
            return None
        networks = existing_onebot.get('networks')
        if not isinstance(networks, dict):
            return None
        servers = networks.get(kind)
        if isinstance(servers, list) and servers and isinstance(servers[0], dict):
            tok = servers[0].get('accessToken')
            if isinstance(tok, str) and tok:
                return tok
        return None

    http_token_path = secrets_dir / 'http-token'
    if http_token_path.exists():
        http_token = (
            http_token_path.read_text(encoding='utf-8').strip()
            or _extract_onebot_token('httpServers')
            or secrets.token_urlsafe(32)
        )
    else:
        http_token = _extract_onebot_token('httpServers') or secrets.token_urlsafe(32)
        _write_private_text(http_token_path, http_token)

    ws_token_path = secrets_dir / 'ws-token'
    if ws_token_path.exists():
        ws_token = (
            ws_token_path.read_text(encoding='utf-8').strip()
            or _extract_onebot_token('wsServers')
            or secrets.token_urlsafe(32)
        )
    else:
        ws_token = _extract_onebot_token('wsServers') or secrets.token_urlsafe(32)
        _write_private_text(ws_token_path, ws_token)

    # c) config/webui.json (SnowLuma scrypt N=16384, r=8, p=1, dklen=64)
    webui_path = config_dir / 'webui.json'
    if not webui_path.exists():
        salt = os.urandom(16)
        password_hash = hashlib.scrypt(
            webui_password.encode('utf-8'),
            salt=salt,
            n=16384,
            r=8,
            p=1,
            dklen=64,
        )
        now_iso = datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%f')[:-3] + 'Z'
        _write_private_json(webui_path, {
            'passwordHash': password_hash.hex(),
            'passwordSalt': salt.hex(),
            'mustChangePassword': False,
            'generatedAt': now_iso,
            'updatedAt': now_iso,
        })

    # d) config/runtime.json
    runtime_path = config_dir / 'runtime.json'
    if not runtime_path.exists():
        _write_private_json(runtime_path, {
            'webuiPort': 5099,
            'hookAutoLoad': False,
            'webuiHost': '127.0.0.1',
            'webuiTls': {'enabled': False},
            'trustProxy': '',
            'logMaxTotalMb': 1024,
            'logRetainDays': 7,
            'logPerUin': False,
        })

    # e) config/onebot.json
    if not onebot_path.exists():
        _write_private_json(onebot_path, {
            'networks': {
                'httpServers': [{
                    'name': 'http-default',
                    'host': '127.0.0.1',
                    'port': 3000,
                    'path': '/',
                    'enableWebSocket': False,
                    'enableSse': False,
                    'accessToken': http_token,
                    'messageFormat': 'array',
                    'reportSelfMessage': False,
                }],
                'httpClients': [],
                'wsServers': [{
                    'name': 'ws-default',
                    'host': '127.0.0.1',
                    'port': 3001,
                    'path': '/',
                    'role': 'Universal',
                    'accessToken': ws_token,
                    'messageFormat': 'array',
                    'reportSelfMessage': False,
                }],
                'wsClients': [],
            },
            'statusCommand': {
                'enabled': True,
                'swallow': False,
                'cooldownSeconds': 5,
                'trigger': '#sl',
            },
            'historySync': {'enabled': False},
            'notifications': {'channelIds': []},
        })


def start(name, args, env, cwd=None):
    path = snow / (name + '-managed.log')
    if path.exists() and path.stat().st_size > 2 * 1024 * 1024:
        path.replace(path.with_suffix('.previous.log'))
    if stopping:
        raise StopRequested()
    previous_mask = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM, signal.SIGINT})
    try:
        with path.open('ab') as log:
            proc = subprocess.Popen(args, env=env, cwd=cwd, stdout=log,
                stderr=subprocess.STDOUT, start_new_session=True,
                preexec_fn=lambda: signal.pthread_sigmask(signal.SIG_SETMASK, previous_mask))
        children.append(proc)
        named_children[name] = proc
        save(snow / (name + '-process.json'), {'pid': proc.pid, 'args': args,
                                              'managedBy': os.getpid()})
    finally:
        # Deliver a pending stop only after the new child has been registered.
        signal.pthread_sigmask(signal.SIG_SETMASK, previous_mask)
    return proc


def request_stop(signum, _frame=None):
    global stopping, stop_signal
    stopping = True
    stop_signal = signum
    if not closing:
        # Unwind Popen/HTTP locks before teardown; never wait in a signal handler.
        raise StopRequested()


def stop():
    global stopping, closing
    if closing:
        return
    closing = True
    stopping = True
    save(snow / 'managed-status.json', {'ready': False, 'reason': 'resource-stop' if (snow / 'resource-stop.json').exists() else 'stopping',
                                       'at': int(time.time() * 1000)})
    if stop_signal is not None:
        save(snow / 'lifecycle.json', {'reason': signal.Signals(stop_signal).name,
                                      'at': int(time.time() * 1000)})
    try:
        stop_desktop(named_children)
    except Exception as error:
        save(snow / 'teardown-error.json', {'type': type(error).__name__, 'at': int(time.time() * 1000)})
        (snow / 'teardown-error-private.log').write_text(traceback.format_exc())
        raise


def command(args):
    return subprocess.run(args, env=env, capture_output=True, timeout=15,
                          check=True).stdout


def api(route, data=None, token=None, timeout=10, base_url='http://127.0.0.1:5099/api/'):
    headers = {'content-type': 'application/json'}
    if token:
        headers['x-snowluma-token'] = token
    request = urllib.request.Request(base_url + route,
                                     data=None if data is None else json.dumps(data).encode(),
                                     headers=headers)
    with urllib.request.urlopen(request, timeout=timeout) as response:
        value = json.load(response)
    if value.get('success') is False:
        raise RuntimeError('SnowLuma operation failed: ' + route.split('/')[0])
    return value


def attach_managed_qq(
    qq_proc,
    snow_proc,
    token,
    call_api=api,
    discovery_timeout=QQ_DISCOVERY_TIMEOUT,
    discovery_interval=QQ_DISCOVERY_INTERVAL,
    load_attempts=QQ_LOAD_ATTEMPTS,
    load_retry_delay=QQ_LOAD_RETRY_DELAY,
    sleep_fn=time.sleep,
    monotonic_fn=time.monotonic,
):
    """Wait for SnowLuma to discover the freshly started QQ PID, then load its hook with bounded retries."""
    qq_pid = qq_proc.pid

    def check_alive():
        if stopping:
            raise StopRequested()
        if qq_proc.poll() is not None:
            raise RuntimeError('Managed QQ exited before hook injection')
        if snow_proc is not None and snow_proc.poll() is not None:
            raise RuntimeError('SnowLuma exited before hook injection')

    deadline = monotonic_fn() + discovery_timeout
    discovered = False
    while True:
        check_alive()
        try:
            processes = call_api('processes', token=token).get('list', [])
            if any(isinstance(p, dict) and p.get('pid') == qq_pid for p in processes):
                discovered = True
                break
        except StopRequested:
            raise
        except Exception:
            pass
        remaining = deadline - monotonic_fn()
        if remaining <= 0:
            break
        sleep_fn(min(discovery_interval, remaining))

    if not discovered:
        check_alive()
        raise RuntimeError('SnowLuma did not discover managed QQ process in time')

    last_error = None
    attempts = max(1, int(load_attempts))
    for attempt in range(attempts):
        check_alive()
        try:
            return call_api('processes/' + str(qq_pid) + '/load', {}, token, timeout=35)
        except StopRequested:
            raise
        except Exception as error:
            last_error = error
            if attempt + 1 >= attempts:
                break
            check_alive()
            sleep_fn(load_retry_delay)

    check_alive()
    raise RuntimeError('SnowLuma hook load failed after retries') from last_error


def refresh_startup_info(startup_probe, current=None, cmd=None):
    """Refresh coreEpoch/identity from startup-status.mjs without caching stale boot values."""
    if not startup_probe or not startup_probe.exists():
        return current or {}
    try:
        argv = cmd if cmd is not None else ['/usr/local/bin/node', str(startup_probe)]
        check = subprocess.run(argv, capture_output=True, timeout=8, check=True)
        parsed = json.loads(check.stdout)
        if isinstance(parsed, dict):
            return parsed
    except (subprocess.SubprocessError, ValueError, OSError):
        pass
    return current or {}


def poll_snowluma_state(fetch_processes, qq_pid, failures, reauth=None):
    """Tolerate transient SnowLuma API jitter with bounded exponential backoff."""
    try:
        processes = fetch_processes()
        own = next((p for p in processes if p.get('pid') == qq_pid), {})
        if own.get('connected'):
            return True, own.get('loggedIn') is True, 0, 0.0
        failures += 1
        if failures >= API_FAILURE_THRESHOLD:
            raise RuntimeError('SnowLuma lost the managed QQ connection')
        return False, False, failures, min(API_BACKOFF_MAX, API_BACKOFF_BASE * (2 ** (failures - 1)))
    except RuntimeError:
        raise
    except Exception as error:
        if reauth is not None and getattr(error, 'code', None) == 401:
            try:
                reauth()
                processes = fetch_processes()
                own = next((p for p in processes if p.get('pid') == qq_pid), {})
                if own.get('connected'):
                    return True, own.get('loggedIn') is True, 0, 0.0
            except Exception:
                pass
        failures += 1
        if failures >= API_FAILURE_THRESHOLD:
            raise RuntimeError('SnowLuma API unavailable after consecutive failures') from error
        return False, False, failures, min(API_BACKOFF_MAX, API_BACKOFF_BASE * (2 ** (failures - 1)))


def cleanup_orphans(directory, display_lock=Path('/tmp/.X99-lock'), session_bus=None):
    """Drain orphaned child groups and stale locks left behind by a previous SIGKILLed guardian."""
    me = os.getpid()
    live_dbus = False
    for name in ('qq', 'snowluma', 'dbus', 'xvfb'):
        record_file = directory / (name + '-process.json')
        if not record_file.exists():
            continue
        try:
            record = json.loads(record_file.read_text())
        except (OSError, ValueError):
            record_file.unlink(missing_ok=True)
            continue
        manager_pid = record.get('managedBy')
        child_pid = record.get('pid')
        if isinstance(manager_pid, int) and manager_pid > 0 and manager_pid != me and leader_alive(manager_pid):
            if name == 'dbus':
                live_dbus = True
            continue
        if isinstance(child_pid, int) and child_pid > 0 and child_pid != me:
            for sig, wait_sec in ((signal.SIGTERM, 1.0), (signal.SIGKILL, 1.0)):
                if not leader_alive(child_pid) and not group_alive(child_pid):
                    break
                try:
                    os.killpg(child_pid, sig)
                except ProcessLookupError:
                    try:
                        os.kill(child_pid, sig)
                    except ProcessLookupError:
                        pass
                except PermissionError:
                    pass
                until = time.monotonic() + wait_sec
                while (leader_alive(child_pid) or group_alive(child_pid)) and time.monotonic() < until:
                    time.sleep(.05)
        record_file.unlink(missing_ok=True)
    if display_lock and display_lock.exists():
        stale_lock = True
        try:
            lock_pid = int(display_lock.read_text().strip())
            if lock_pid > 0 and leader_alive(lock_pid):
                stale_lock = False
        except (OSError, ValueError):
            stale_lock = True
        if stale_lock:
            try:
                display_lock.unlink(missing_ok=True)
            except OSError:
                pass
            if display_lock == Path('/tmp/.X99-lock'):
                x_socket = Path('/tmp/.X11-unix/X99')
                try:
                    if x_socket.exists() and x_socket.stat().st_uid == os.getuid():
                        x_socket.unlink(missing_ok=True)
                except OSError:
                    pass
    bus_path = session_bus if session_bus is not None else (directory / 'session-bus')
    if not live_dbus and bus_path and bus_path.exists():
        try:
            bus_path.unlink(missing_ok=True)
        except OSError:
            pass


if __name__ == '__main__':
    os.umask(0o077)
    # Keep private child crashes from filling the product disk with kernel cores.
    # QQ's own bounded Crashpad diagnostics remain available.
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    login.mkdir(mode=0o700, exist_ok=True)
    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)

    env = dict(os.environ, PATH=str(root / 'usr/bin') + ':' + os.environ['PATH'],
               LD_LIBRARY_PATH=(deps / 'runtime-library-path.txt').read_text().strip(),
               DISPLAY=':99', XKB_CONFIG_ROOT=str(root / 'usr/share/X11/xkb'),
               XDG_DATA_DIRS=str(root / 'usr/share') + ':/usr/share',
               FONTCONFIG_PATH=str(root / 'etc/fonts'),
               FONTCONFIG_FILE=str(root / 'etc/fonts/fonts.conf'))

    startup = {}
    try:
        if (snow / 'resource-stop.json').exists():
            raise ResourceStop()
        # The lightweight guardian may start with the supervisor. The desktop waits
        # for verified chat, avatar and the first app pass; owner login can prioritize it.
        startup_probe = Path(__file__).with_name('startup-status.mjs')
        waiting_since = time.monotonic()
        while not stopping and startup_probe.exists():
            try:
                check = subprocess.run(['/usr/local/bin/node', str(startup_probe)],
                                       capture_output=True, timeout=8, check=True)
                startup = json.loads(check.stdout)
                if startup.get('qqAllowed'):
                    break
                reason = 'startup-deferred' if startup.get('appsAllowed') and time.monotonic() - waiting_since > 90 else 'startup-waiting'
            except (subprocess.SubprocessError, ValueError):
                reason = 'startup-waiting'
            save(snow / 'managed-status.json', {'ready': False, 'reason': reason,
                                               'coreEpoch': startup.get('coreEpoch'),
                                               'identity': startup.get('identity'),
                                               'platformInstanceId': startup.get('platformInstanceId'),
                                               'at': int(time.time() * 1000)})
            time.sleep(1)
        if stopping:
            raise SystemExit(0)
        cleanup_orphans(snow)
        with socket.socket() as port_probe:
            port_probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            port_probe.bind(('127.0.0.1', 5099))
        # QQ can render its QR without CJK fonts while hiding every Chinese login
        # error. Require actual Chinese coverage before exposing that login UI.
        languages = command([str(root / 'usr/bin/fc-match'), '-f', '%{lang}', 'sans:lang=zh-cn']).decode()
        if 'zh-cn' not in languages.split('|'):
            raise RuntimeError('Chinese font coverage is required for QQ login diagnostics')
        # Debian's xkbcomp search directory is compiled in. Recreate the recorded
        # user-prefix relocation after /tmp cleanup; preserve the original binary.
        relocation = read(deps / 'xvfb-relocation.json')
        compiler = Path(relocation['to'])
        compiler.mkdir(mode=0o700, exist_ok=True)
        assert compiler.stat().st_uid == os.getuid() and compiler.stat().st_mode & 0o077 == 0
        link = compiler / 'xkbcomp'
        if not link.exists():
            link.symlink_to(root / 'usr/bin/xkbcomp')
        assert link.resolve() == (root / 'usr/bin/xkbcomp').resolve()
        executable = Path(relocation['patched'])
        assert hashlib.sha256(executable.read_bytes()).hexdigest() == relocation['patchedSha256']
        xvfb = start('xvfb', [str(executable), ':99', '-screen', '0', '1024x768x24',
                             '-nolisten', 'tcp', '-ac', '-xkbdir', env['XKB_CONFIG_ROOT']], env)
        for _ in range(30):
            try:
                if xvfb.poll() is not None:
                    raise RuntimeError('Virtual display failed before readiness')
                display_lock = Path('/tmp/.X99-lock')
                if not display_lock.exists() or int(display_lock.read_text().strip()) != xvfb.pid:
                    time.sleep(.1)
                    continue
                command([str(root / 'usr/bin/xdpyinfo')])
                if xvfb.poll() is not None:
                    raise RuntimeError('Virtual display exited during readiness')
                break
            except subprocess.SubprocessError:
                if xvfb.poll() is not None:
                    raise RuntimeError('Virtual display failed')
                time.sleep(.3)
        else:
            raise RuntimeError('Virtual display unavailable')

        dbus = start('dbus', [str(root / 'usr/bin/dbus-daemon'), '--nofork',
                              '--config-file=' + str(root / 'usr/share/dbus-1/session.conf'),
                              '--address=unix:path=' + str(snow / 'session-bus')], env)
        time.sleep(.1)
        if dbus.poll() is not None:
            raise RuntimeError('Session bus failed before QQ startup')
        env['DBUS_SESSION_BUS_ADDRESS'] = 'unix:path=' + str(snow / 'session-bus')
        ensure_managed_qq_bootstrap(snow)
        assert read(snow / 'managed-desktop.json')['profile'] == str(Path.home() / '.config/QQ')
        qq = start('qq', [str(base / 'linux-qq-3.2.34/opt/QQ/qq'), '--no-sandbox',
                          '--disable-gpu', '--disable-dev-shm-usage'], env)
        snow_env = dict(env, NODE_OPTIONS='--max-old-space-size=192',
                        SNOWLUMA_WEBUI_HOST='127.0.0.1', SNOWLUMA_WEBUI_PORT='5099',
                        SNOWLUMA_HOOK_AUTOLOAD='0', SNOWLUMA_UPDATE_CHECK='0',
                        SNOWLUMA_LOG_MAX_TOTAL_MB='16', SNOWLUMA_ACCEPT_EULA='1',
                        SNOWLUMA_ACCEPT_PRIVACY='1')
        snow_proc = start('snowluma', ['/usr/local/bin/node', str(snow / 'index.mjs')], snow_env, str(snow))
        password = read(snow / 'operator-credentials.json')['webuiPassword']
        for _ in range(60):
            try:
                token = api('login', {'password': password})['token']
                break
            except Exception:
                if snow_proc.poll() is not None:
                    raise RuntimeError('SnowLuma startup failed')
                time.sleep(.5)
        else:
            raise RuntimeError('SnowLuma console unavailable')
        save(snow / 'session.json', {'token': token})
        # Attach only the freshly started managed QQ process, never all user QQs.
        attach_managed_qq(qq, snow_proc, token)
        for _ in range(60):
            own = next((p for p in api('processes', token=token).get('list', []) if p['pid'] == qq.pid), {})
            if own.get('connected'):
                break
            if qq.poll() is not None:
                raise RuntimeError('Managed QQ exited before connection')
            time.sleep(.5)
        else:
            raise RuntimeError('Managed QQ hook did not connect')
        last_auth = time.monotonic()
        last_startup_refresh = time.monotonic()
        api_failures = 0
        last_online = False
        memory = GatewayMemory()
        last_memory_sample = 0
        last_window_check = 0
        sample = {}
        groups = {qq.pid: 'qq', snow_proc.pid: 'snowluma', xvfb.pid: 'xvfb', dbus.pid: 'dbus'}
        window = QQLoginWindow(root, env, qq.pid)
        request_id = None
        request_reused = False
        pending = None
        response = None
        action_error = None
        last_digest = None
        generated_at = None
        unknown_since = None
        print('QQ desktop and SnowLuma started; account login is checked separately.', flush=True)

        def renew_token():
            global token, last_auth
            token = api('login', {'password': password})['token']
            save(snow / 'session.json', {'token': token})
            last_auth = time.monotonic()

        while not stopping:
            if any(proc.poll() is not None for proc in children):
                raise RuntimeError('Managed QQ dependency exited')
            tick = time.monotonic()
            if startup_probe.exists() and tick - last_startup_refresh >= STARTUP_REFRESH_INTERVAL:
                startup = refresh_startup_info(startup_probe, startup)
                last_startup_refresh = tick
            if tick - last_memory_sample >= 5:
                sample = memory.read()
                last_memory_sample = tick
                sample['processes'] = process_memory(groups)
                critical = memory.record(sample, int(time.time() * 1000))
                try:
                    save(snow / 'memory-samples.json', {'samples': list(memory.samples)})
                except OSError:
                    pass  # The process protection does not depend on diagnostic storage.
                if critical:
                    save(snow / 'resource-stop.json', {'at': int(time.time() * 1000),
                        'memoryEffective': sample['effective'], 'sample': memory.samples[-1]})
                    raise ResourceStop()
            if time.monotonic() - last_auth > 20 * 60:
                try:
                    renew_token()
                except Exception:
                    pass
            connected, online, api_failures, api_backoff = poll_snowluma_state(
                lambda: api('processes', token=token).get('list', []),
                qq.pid, api_failures, reauth=renew_token)
            if not connected:
                save(snow / 'managed-status.json', {'ready': True, 'qqProcessConnected': False,
                           'loggedIn': last_online, 'coreEpoch': startup.get('coreEpoch'),
                           'identity': startup.get('identity'), 'platformInstanceId': startup.get('platformInstanceId'),
                           'memoryCurrent': sample.get('current'), 'memoryEffective': sample.get('effective'),
                           'deferBackground': memory.deferred, 'at': int(time.time() * 1000)})
                wait_until = time.monotonic() + api_backoff
                while not stopping and time.monotonic() < wait_until:
                    time.sleep(min(.25, max(0.0, wait_until - time.monotonic())))
                continue
            last_online = online
            request_file = login / 'request.json'
            request = read(request_file) if request_file.exists() else None
            fresh_request = request and request.get('id') and not request.get('wakeOnly') and request.get('id') != request_id and abs(time.time() * 1000 - request.get('requestedAt', 0)) < 30000
            if fresh_request:
                request_id = request['id']
                pending = {'id': request_id, 'refresh': request.get('refresh') is True,
                           'startedAt': time.monotonic()}
                response = None
                unknown_since = None
                action_error = None
                (login / 'qr.json').unlink(missing_ok=True)
            stamp = int(time.time() * 1000)
            if online:
                save(login / 'status.json', {'state': 'online', 'updatedAt': stamp})
                save(login / 'qr.json', {'phase': 'online', 'requestId': request_id, 'updatedAt': stamp})
                pending = None
                (login / 'qr.png').unlink(missing_ok=True)
            if not online and login_window_due(tick, last_window_check,
                    requested_at=request.get('requestedAt') if request else None,
                    wall_time=time.time(), pending=bool(pending), deferred=memory.deferred):
                last_window_check = tick
                try:
                    frame = window.inspect()
                except (subprocess.SubprocessError, ValueError, OSError):
                    frame = {'state': 'unavailable'}
                phase = frame['state']
                if phase in ('preparing', 'unavailable'):
                    unknown_since = unknown_since or time.monotonic()
                    if time.monotonic() - unknown_since > 12:
                        phase = 'attention-required'
                else:
                    unknown_since = None
                if pending:
                    try:
                        step = window.prepare(frame, pending)
                        phase = step['state']
                        if step.get('action'):
                            save(snow / 'last-login-action.json', {'requestId': request_id, 'qqPid': qq.pid,
                                                                 'action': step['action'], 'at': stamp})
                            unknown_since = None
                        if phase != 'waiting' and step.get('done'):
                            response = {'phase': phase, 'requestId': request_id, 'updatedAt': stamp}
                            pending = None
                        elif phase != 'waiting' and time.monotonic() - pending['startedAt'] > 15:
                            phase = 'attention-required'
                            response = {'phase': phase, 'requestId': request_id, 'updatedAt': stamp}
                            pending = None
                    except (RuntimeError, subprocess.SubprocessError, OSError) as error:
                        action_error = 'login-action-failed'
                        pending = None
                        save(snow / 'last-action-error.json', {'requestId': request_id, 'type': type(error).__name__, 'at': stamp})
                status = {'state': phase, 'updatedAt': stamp}
                if phase == 'waiting':
                    action_error = None
                    image = frame['image']
                    digest = hashlib.sha256(image).hexdigest()
                    if digest != last_digest:
                        generated_at = stamp
                    last_digest = digest
                    if pending:
                        request_reused = not pending.get('changed', False)
                    temporary = login / 'qr.png.tmp'
                    temporary.write_bytes(image)
                    temporary.replace(login / 'qr.png')
                    if response is None:
                        save(login / 'qr.json', {'phase': 'waiting', 'imageSha256': digest,
                                                 'updatedAt': stamp, 'generatedAt': generated_at,
                                                 'requestId': request_id,
                                                 'reused': request_reused})
                    pending = None
                else:
                    if response is None:
                        (login / 'qr.json').unlink(missing_ok=True)
                    if frame.get('attentionImage'):
                        temporary = login / 'attention.png.tmp'
                        temporary.write_bytes(frame['attentionImage'])
                        temporary.replace(login / 'attention.png')
                        status['attentionSha256'] = hashlib.sha256(frame['attentionImage']).hexdigest()
                if action_error:
                    status['state'] = 'attention-required'
                    if frame.get('attentionImage'):
                        temporary = login / 'attention.png.tmp'
                        temporary.write_bytes(frame['attentionImage'])
                        temporary.replace(login / 'attention.png')
                        status['attentionSha256'] = hashlib.sha256(frame['attentionImage']).hexdigest()
                    response = {'requestId': request_id, 'error': action_error, 'updatedAt': stamp}
                # Keep a non-image reply until the next explicit request. A short
                # state transition must not make the caller miss its response.
                if response is not None:
                    save(login / 'qr.json', response)
                save(login / 'status.json', status)
            save(snow / 'managed-status.json', {'ready': True, 'qqProcessConnected': True,
                       'loggedIn': online, 'coreEpoch': startup.get('coreEpoch'),
                       'identity': startup.get('identity'), 'platformInstanceId': startup.get('platformInstanceId'), 'memoryCurrent': sample.get('current'),
                       'memoryEffective': sample.get('effective'),
                       'deferBackground': memory.deferred, 'at': int(time.time() * 1000)})
            for logfile in snow.glob('*-managed.log'):
                if logfile.stat().st_size > 2 * 1024 * 1024:
                    with logfile.open('wb'):
                        pass
            for _ in range(2):
                if stopping:
                    break
                time.sleep(.25)
    except StopRequested:
        pass
    except ResourceStop:
        # The supervisor also restarts clean exits. Keep a small, inactive guardian
        # here so memory pressure cannot create a QQ restart loop. An operator must
        # review the persistent stop marker and explicitly restart this service.
        save(snow / 'managed-status.json', {'ready': False, 'reason': 'resource-stop',
                                           'at': int(time.time() * 1000)})
        print('QQ stopped for resource review.', flush=True)
        stop()
        def leave_pause(*_args):
            raise SystemExit(0)
        signal.signal(signal.SIGTERM, leave_pause)
        signal.signal(signal.SIGINT, leave_pause)
        while True:
            signal.pause()
    except Exception as error:
        # Do not emit exception payloads from third-party APIs or credentials.
        print('QQ service stopped: ' + type(error).__name__ + '. Inspect private diagnostics.', file=sys.stderr, flush=True)
        save(snow / 'managed-error.json', {'type': type(error).__name__, 'dependencies': {name: proc.poll() for name, proc in named_children.items()}, 'at': int(time.time() * 1000)})
        (snow / 'managed-error-private.log').write_text(traceback.format_exc())
        sys.exit(1)
    finally:
        (login / 'qr.json').unlink(missing_ok=True)
        save(login / 'status.json', {'state': 'reconnecting', 'updatedAt': int(time.time() * 1000)})
        reason = 'resource-stop' if (snow / 'resource-stop.json').exists() else 'stopped' if stop_signal is not None else 'startup-deferred'
        stop()
        save(snow / 'managed-status.json', {'ready': False, 'reason': reason,
                                           'coreEpoch': startup.get('coreEpoch'), 'at': int(time.time() * 1000)})
