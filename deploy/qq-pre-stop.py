#!/usr/bin/env python3
"""Complete QQ's own shutdown before supervisord starts its signal wait."""
import sys
sys.dont_write_bytecode = True

import json
import os
from pathlib import Path
import signal
import time
from qq_gateway_lifecycle import group_alive, leader_alive


def find_guardian(script, procfs=Path('/proc')):
    matches = []
    for entry in procfs.iterdir():
        if not entry.name.isdigit():
            continue
        try:
            if entry.stat().st_uid != os.getuid():
                continue
            argv = (entry / 'cmdline').read_bytes().split(bytes([0]))
            if len(argv) < 2 or not Path(os.fsdecode(argv[0])).name.startswith('python'):
                continue
            if os.fsencode(script) in argv[1:]:
                matches.append(int(entry.name))
        except (FileNotFoundError, ProcessLookupError):
            continue
    if len(matches) > 1:
        raise RuntimeError('Multiple managed QQ guardians; refusing an ambiguous stop')
    return matches[0] if matches else None


def owned_groups(directory, guardian):
    groups = set()
    for name in ('qq', 'snowluma', 'dbus', 'xvfb'):
        file = directory / (name + '-process.json')
        if not file.exists():
            continue
        try:
            record = json.loads(file.read_text())
        except (OSError, ValueError):
            continue
        pid = record.get('pid')
        if record.get('managedBy') == guardian and isinstance(pid, int) and pid > 0:
            groups.add(pid)
    return groups


def cleanup_orphan_groups(directory, timeout=3):
    """Drain any remaining managed child groups whose guardian already died."""
    orphans = set()
    for name in ('qq', 'snowluma', 'dbus', 'xvfb'):
        file = directory / (name + '-process.json')
        if not file.exists():
            continue
        try:
            record = json.loads(file.read_text())
        except (OSError, ValueError):
            file.unlink(missing_ok=True)
            continue
        manager = record.get('managedBy')
        pid = record.get('pid')
        if isinstance(manager, int) and manager > 0 and leader_alive(manager):
            continue
        if isinstance(pid, int) and pid > 0 and (leader_alive(pid) or group_alive(pid)):
            orphans.add(pid)
        else:
            file.unlink(missing_ok=True)
    if not orphans:
        return []
    for sig, wait_sec in ((signal.SIGTERM, min(1.5, timeout / 2)), (signal.SIGKILL, max(0.5, timeout / 2))):
        for pid in sorted(orphans):
            if not leader_alive(pid) and not group_alive(pid):
                continue
            try:
                os.killpg(pid, sig)
            except ProcessLookupError:
                try:
                    os.kill(pid, sig)
                except ProcessLookupError:
                    pass
            except PermissionError:
                pass
        until = time.monotonic() + wait_sec
        while any(leader_alive(pid) or group_alive(pid) for pid in orphans) and time.monotonic() < until:
            time.sleep(.05)
    for name in ('qq', 'snowluma', 'dbus', 'xvfb'):
        file = directory / (name + '-process.json')
        if file.exists():
            try:
                rec = json.loads(file.read_text())
                if rec.get('pid') in orphans and not group_alive(rec['pid']):
                    file.unlink(missing_ok=True)
            except (OSError, ValueError):
                file.unlink(missing_ok=True)
    return sorted(orphans)


def stop_guardian(guardian, directory, timeout=20):
    groups = owned_groups(directory, guardian)
    try:
        os.kill(guardian, signal.SIGTERM)
    except ProcessLookupError:
        pass
    start_at = time.monotonic()
    deadline = start_at + timeout
    escalate_at = start_at + max(timeout * 0.8, timeout - 3.0)
    escalated = False
    while True:
        # A stop may arrive during startup. Include any child registered before
        # the guardian handled its pending TERM, rather than freezing one list.
        groups.update(owned_groups(directory, guardian))
        if not leader_alive(guardian) and not any(group_alive(pid) for pid in groups):
            return {'state': 'stopped', 'guardian': guardian, 'groups': sorted(groups)}
        now_t = time.monotonic()
        if not escalated and now_t >= escalate_at:
            escalated = True
            for pid in sorted(groups):
                if leader_alive(pid) or group_alive(pid):
                    try:
                        os.killpg(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    except PermissionError:
                        pass
            if leader_alive(guardian):
                try:
                    os.kill(guardian, signal.SIGKILL)
                except ProcessLookupError:
                    pass
        if now_t >= deadline:
            raise RuntimeError('Managed QQ shutdown did not complete before the stop hook deadline')
        time.sleep(.05)


def main():
    script = Path(__file__).with_name('serve-qq-gateway.py')
    directory = Path.home() / '.local/share/whale-nest/qq-gateways/snowluma-v2.4.2'
    guardian = find_guardian(script)
    if guardian is None:
        cleaned = cleanup_orphan_groups(directory) if directory.exists() else []
        print(json.dumps({'state': 'absent', **({'cleanedOrphans': cleaned} if cleaned else {})}))
        return
    result = {**stop_guardian(guardian, directory), 'completedAt': time.time()}
    temporary = directory / ('pre-stop-result.' + str(os.getpid()) + '.tmp')
    temporary.write_text(json.dumps(result))
    temporary.chmod(0o600)
    temporary.replace(directory / 'pre-stop-result.json')
    print(json.dumps(result))


if __name__ == '__main__':
    main()
