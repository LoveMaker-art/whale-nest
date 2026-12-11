#!/usr/bin/env python3
"""Orderly drain for the managed QQ desktop gateway (supervisord or native plugin supervision)."""
import sys
sys.dont_write_bytecode = True

import json
import os
from pathlib import Path
import signal
import resource
import subprocess
import time
from qq_gateway_lifecycle import stop_desktop, group_alive, leader_alive

GATEWAY_SCRIPTS = ('serve-qq-gateway.py', 'bootstrap-qq-gateway.py')
CHILD_ORDER = ('qq', 'snowluma', 'dbus', 'xvfb')


class OwnedProcess:
    def __init__(self, pid):
        self.pid = pid

    def poll(self):
        return None if leader_alive(self.pid) else 0

    def wait(self, timeout):
        until = time.monotonic() + timeout
        while leader_alive(self.pid) and time.monotonic() < until:
            time.sleep(.05)
        if leader_alive(self.pid):
            raise subprocess.TimeoutExpired('owned QQ process group', timeout)
        return 0


def is_gateway_cmdline(cmd):
    if len(cmd) < 2:
        return False
    exe_name = Path(os.fsdecode(cmd[0])).name
    if not exe_name.startswith('python'):
        return False
    return any(
        Path(os.fsdecode(arg)).name in GATEWAY_SCRIPTS
        for arg in cmd[1:]
        if arg
    )


def supervisord_stop_succeeded(returncode, stdout=b'', stderr=b''):
    if returncode != 0:
        return False
    combined = (stdout or b'') + b'\n' + (stderr or b'')
    lower = combined.decode('utf-8', errors='replace').lower()
    if 'no such process' in lower or 'not found' in lower or 'error' in lower:
        return False
    return True


def run_supervisord_stop(ctl, timeout=60):
    try:
        res = subprocess.run(ctl, check=False, timeout=timeout, capture_output=True)
    except (FileNotFoundError, OSError):
        return False
    return supervisord_stop_succeeded(res.returncode, res.stdout, res.stderr)


def _stop_guardian_directly(guardian, kill_fn=os.kill, leader_alive_fn=leader_alive, grace=5.0, kill_wait=2.0):
    if not leader_alive_fn(guardian):
        return
    try:
        kill_fn(guardian, signal.SIGTERM)
    except ProcessLookupError:
        return
    until = time.monotonic() + grace
    while leader_alive_fn(guardian) and time.monotonic() < until:
        time.sleep(.05)
    if leader_alive_fn(guardian):
        try:
            kill_fn(guardian, signal.SIGKILL)
        except ProcessLookupError:
            return
        until = time.monotonic() + kill_wait
        while leader_alive_fn(guardian) and time.monotonic() < until:
            time.sleep(.05)


def drain_with_guardian(
    guardian,
    named,
    ctl,
    *,
    stop_desktop_fn=stop_desktop,
    kill_fn=os.kill,
    group_alive_fn=group_alive,
    leader_alive_fn=leader_alive,
    read_proc_status_fn=None,
):
    if read_proc_status_fn is None:
        def read_proc_status_fn(pid):
            status_path = Path('/proc') / str(pid) / 'status'
            return status_path.read_text() if status_path.exists() else ''

    # Freeze only the guardian, never QQ. Drain every verified group and
    # resume the guardian only after supervisor stop (or direct fallback) is ready.
    kill_fn(guardian, signal.SIGSTOP)
    supervisord_managed = False
    try:
        stop_desktop_fn(named)
        command = None
        try:
            command = subprocess.Popen(ctl, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except (FileNotFoundError, OSError):
            command = None

        if command is not None:
            until = time.monotonic() + 5
            while command.poll() is None and time.monotonic() < until:
                state = read_proc_status_fn(guardian)
                pending = [
                    int(line.split()[1], 16)
                    for line in state.splitlines()
                    if line.startswith(('SigPnd:', 'ShdPnd:'))
                ]
                if any(mask & (1 << (signal.SIGTERM - 1)) for mask in pending):
                    break
                time.sleep(.02)

        try:
            kill_fn(guardian, signal.SIGCONT)
        except ProcessLookupError:
            pass

        if command is not None:
            output, error = command.communicate(timeout=60)
            supervisord_managed = supervisord_stop_succeeded(command.returncode, output, error)

        if not supervisord_managed:
            _stop_guardian_directly(guardian, kill_fn=kill_fn, leader_alive_fn=leader_alive_fn)

        assert all(not group_alive_fn(proc.pid) for proc in named.values())
    finally:
        try:
            kill_fn(guardian, signal.SIGCONT)
        except ProcessLookupError:
            pass
    return {
        'state': 'stopped',
        'legacyOrderCorrected': True,
        'supervisordManaged': supervisord_managed,
    }


def _matches_recorded_args(pid, record):
    recorded = record.get('args')
    if not isinstance(recorded, list) or not recorded:
        return False
    cmdline_path = Path('/proc') / str(pid) / 'cmdline'
    try:
        actual = [part for part in cmdline_path.read_bytes().split(bytes([0])) if part]
    except OSError:
        return False
    if not actual:
        return False
    return Path(os.fsdecode(actual[0])).name == Path(str(recorded[0])).name


def stop_qq_desktop(snow=None, ctl=None):
    if snow is None:
        snow = Path(os.environ.get('WHALENEST_QQ_SNOW_DIR') or (Path.home() / '.local/share/whale-nest/qq-gateways/snowluma-v2.4.2'))
    if ctl is None:
        supervisord_bin = os.environ.get('WHALENEST_SUPERVISORD_BIN') or '/opt/clawnest/bin/supervisord'
        ctl = [supervisord_bin, 'ctl', 'stop', 'whalenest-qq']

    named = {}
    orphans = {}
    guardian = None
    for name in CHILD_ORDER:
        p = snow / (name + '-process.json')
        if not p.exists():
            continue
        try:
            record = json.loads(p.read_text())
        except (OSError, ValueError):
            continue
        pid, owner = record.get('pid'), record.get('managedBy')
        if not isinstance(pid, int) or pid <= 0:
            continue
        stat_path = Path('/proc') / str(pid) / 'stat'
        if not stat_path.exists():
            continue
        try:
            stat_info = stat_path.stat()
            fields = stat_path.read_text().rsplit(')', 1)[1].split()
        except OSError:
            continue
        ppid, pgid = int(fields[1]), int(fields[2])
        owner_cmdline = Path('/proc') / str(owner) / 'cmdline' if isinstance(owner, int) and owner > 0 else None
        if owner_cmdline and owner_cmdline.exists() and ppid == owner and pgid == pid:
            cmd = owner_cmdline.read_bytes().split(bytes([0]))
            assert is_gateway_cmdline(cmd), 'Unverified QQ guardian process'
            assert guardian is None or guardian == owner
            guardian = owner
            if hasattr(resource, 'prlimit'):
                resource.prlimit(pid, resource.RLIMIT_CORE, (0, 0))
            named[name] = OwnedProcess(pid)
        elif stat_info.st_uid == os.getuid() and pgid == pid and _matches_recorded_args(pid, record):
            if hasattr(resource, 'prlimit'):
                try:
                    resource.prlimit(pid, resource.RLIMIT_CORE, (0, 0))
                except OSError:
                    pass
            orphans[name] = OwnedProcess(pid)

    if guardian is not None:
        result = drain_with_guardian(guardian, named, ctl)
        if orphans:
            stop_desktop(orphans)
            assert all(not group_alive(proc.pid) for proc in orphans.values())
        return result

    supervisord_managed = run_supervisord_stop(ctl)
    if orphans:
        stop_desktop(orphans)
        assert all(not group_alive(proc.pid) for proc in orphans.values())
    return {
        'state': 'stopped',
        'legacyOrderCorrected': False,
        'supervisordManaged': supervisord_managed,
    }


def main():
    print(json.dumps(stop_qq_desktop()))


if __name__ == '__main__':
    main()
