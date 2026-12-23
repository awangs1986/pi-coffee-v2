#!/usr/bin/env python3
"""Verify each daily Restic job against its own durable receipt and snapshot."""

from contextlib import contextmanager
from datetime import datetime, time, timedelta, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
from zoneinfo import ZoneInfo

CONFIG = Path(__file__).resolve().parent
STATE = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state") / "pi-coffee/disk-backup-monitor"
TIMER_UNIT = "pi-coffee-disk-backup.timer"
TIMER_FILE = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "systemd/user" / TIMER_UNIT
TARGETS = {
    "files": ("pi-coffee-disk-backup.service", "pi-coffee-coffeedev-files", "receipt.json"),
    "gitea": ("pi-coffee-gitea-backup.service", "gitea-router", "gitea-receipt.json"),
}
SHANGHAI = ZoneInfo("Asia/Shanghai")
GRACE = timedelta(minutes=30)
LONG_RUN = timedelta(hours=6)


def stamp():
    return datetime.now(timezone.utc)


def at(value):
    return datetime.fromisoformat(value)


def within_backup_window(now):
    local = now.astimezone(SHANGHAI)
    return (local.hour, local.minute) == (5, 0)


def initialize():
    os.umask(0o077)
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = STATE.lstat()
    if STATE.is_symlink() or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise PermissionError("Backup monitor state must be private")


@contextmanager
def receipt_lock():
    with (STATE / "receipt.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def read_receipt(target):
    try:
        return json.loads((STATE / TARGETS[target][2]).read_text())
    except FileNotFoundError:
        return {}


def save_json(name, data):
    target = STATE / name
    pending = STATE / (name + "." + str(os.getpid()) + ".tmp")
    with pending.open("x") as file:
        json.dump(data, file, ensure_ascii=False, sort_keys=True)
        file.write("\n")
        file.flush()
        os.fsync(file.fileno())
    pending.replace(target)


def log(event):
    line = json.dumps(event, ensure_ascii=False, sort_keys=True)
    with (STATE / "monitor.log").open("a") as file:
        fcntl.flock(file, fcntl.LOCK_EX)
        file.write(line + "\n")
        file.flush()
        os.fsync(file.fileno())
    important = event.get("level") == "warning"
    print(("<4>" if important else "<6>") + line, flush=True)


def invocation(command, target):
    identifier = os.environ.get("INVOCATION_ID", "")
    if not re.fullmatch(r"[0-9a-f]{32}", identifier):
        raise ValueError("Service invocation is missing")
    now = stamp().isoformat()
    with receipt_lock():
        receipt = read_receipt(target)
        latest = receipt.get("latest", {})
        entry = {"id": identifier}
        if command == "backup-start":
            entry.update(started_at=now, result="running")
        else:
            paired = latest.get("id") == identifier and bool(latest.get("started_at"))
            result = os.environ.get("SERVICE_RESULT", "unknown")[:48]
            if result == "exec-condition" and not paired:
                return
            if result == "success" and not paired:
                result = "missing-start-receipt"
            entry.update(
                started_at=latest.get("started_at") if paired else None,
                finished_at=now,
                result=result,
                exit_status=os.environ.get("EXIT_STATUS", "")[:48],
            )
            if result == "success":
                receipt["last_success"] = entry
        receipt["latest"] = entry
        save_json(TARGETS[target][2], receipt)
    log({"at": now, "event": command, "target": target, **entry,
         "level": "warning" if entry["result"] not in ("running", "success") else "info"})


def read_command(argv, seconds=10):
    return subprocess.check_output(argv, text=True, timeout=seconds, stderr=subprocess.DEVNULL)


def unit_properties(unit, names):
    raw = read_command(["/usr/bin/systemctl", "--user", "show", unit,
                        *["--property=" + name for name in names]])
    return dict(line.split("=", 1) for line in raw.splitlines() if "=" in line)


def settings():
    with (CONFIG / "monitor-config.json").open() as file:
        value = json.load(file)
    if not isinstance(value, dict):
        raise ValueError("Invalid backup monitor configuration")
    for key in ("restic", "repository", "mount"):
        if not isinstance(value.get(key), str) or not Path(value[key]).is_absolute():
            raise ValueError("Invalid backup monitor paths")
    if not re.fullmatch("[a-fA-F0-9-]{8,64}", value.get("disk_uuid", "")):
        raise ValueError("Invalid backup disk UUID")
    return value


def backup_disk_available(config):
    try:
        found = read_command(["/usr/bin/findmnt", "-nr", "-o", "UUID", "--mountpoint", config["mount"]])
    except (subprocess.SubprocessError, OSError):
        return False
    return found.strip() == config["disk_uuid"]


def newest_snapshots(config, tag):
    argv = [config["restic"], "--repo", config["repository"],
            "--password-file", str(CONFIG / "repository-password"),
            "--no-cache", "snapshots", "--json", "--host", socket.gethostname(),
            "--tag", tag, "--latest", "4"]
    snapshots = json.loads(read_command(argv, 30))
    if not isinstance(snapshots, list):
        raise ValueError("Unexpected repository status")
    selected = [item for item in snapshots if isinstance(item, dict)
                and isinstance(item.get("tags"), list) and tag in item["tags"]
                and item.get("hostname") == socket.gethostname()
                and isinstance(item.get("id"), str) and re.fullmatch(r"[0-9a-f]{64}", item["id"])]
    return sorted(selected, key=lambda snapshot: at(snapshot["time"]), reverse=True)


def daily_due(now, created):
    local = now.astimezone(SHANGHAI)
    today = datetime.combine(local.date(), time(5), SHANGHAI)
    due = today if local >= today else today - timedelta(days=1)
    first = datetime.combine(created.astimezone(SHANGHAI).date(), time(5), SHANGHAI)
    if first <= created:
        first += timedelta(days=1)
    return (due if due >= first else None), first


def verdict(now, due, running, retrying, receipt, snapshots):
    latest = receipt.get("latest", {})
    started = at(latest["started_at"]) if latest.get("started_at") else None
    if running:
        return ("running_over_6h" if started and now - started > LONG_RUN else "running"), None
    if retrying:
        return "retry_scheduled", None
    if due is None:
        return "waiting_for_first_run", None
    complete = receipt.get("last_success", {})
    if complete:
        start, finish = at(complete["started_at"]), at(complete["finished_at"])
        if start >= due and finish >= start:
            for item in snapshots:
                if start - timedelta(seconds=2) <= at(item["time"]) <= finish + timedelta(seconds=2):
                    return "verified", item
            return "success_without_readable_snapshot", None
    finished = at(latest["finished_at"]) if latest.get("finished_at") else None
    if finished and finished >= due and latest.get("result") not in ("running", "success"):
        return "last_attempt_failed", None
    if now < due + GRACE:
        return "waiting_for_daily_run", None
    if started and started >= due and latest.get("result") == "running":
        return "interrupted_or_no_finish_receipt", None
    return "daily_backup_missing", None


NORMAL = {"verified", "running", "waiting_for_first_run", "waiting_for_daily_run",
          "not_configured"}


def check():
    now = stamp()
    summary = {"at": now.astimezone(SHANGHAI).isoformat(), "event": "check"}
    summary["status"] = scheduled_status(now, summary, "files")
    gitea = {}
    gitea["status"] = scheduled_status(now, gitea, "gitea")
    summary["gitea"] = gitea
    summary["level"] = "info" if summary["status"] in NORMAL and gitea["status"] in NORMAL else "warning"
    save_json("status.json", summary)
    log(summary)


def scheduled_status(now, summary, target):
    unit, tag, _ = TARGETS[target]
    try:
        service = unit_properties(unit, ("LoadState", "FragmentPath", "ActiveState", "SubState", "Result", "NRestarts", "Restart"))
        if target == "gitea" and service["LoadState"] == "not-found":
            return "not_configured"
        if service["LoadState"] != "loaded" or not TIMER_FILE.is_file():
            return "timer_configuration_missing"
        receipt = read_receipt(target)
        created = TIMER_FILE.stat().st_mtime
        if target == "gitea" and not receipt.get("latest"):
            source = Path(service["FragmentPath"])
            if not source.is_absolute() or not source.is_file():
                return "timer_configuration_missing"
            created = max(created, source.stat().st_mtime)
        due, first = daily_due(now, datetime.fromtimestamp(created, timezone.utc))
        summary.update(daily_due=due.isoformat() if due else None, first_due=first.isoformat())
        timer = unit_properties(TIMER_UNIT, ("ActiveState", "UnitFileState", "TimersCalendar", "NextElapseUSecRealtime", "Persistent"))
        summary.update(timer=timer["ActiveState"], next_trigger=timer["NextElapseUSecRealtime"],
                       service=service["SubState"], result=service["Result"], restarts=service["NRestarts"])
        if latest := receipt.get("latest"):
            summary["last_attempt_at"] = latest.get("finished_at") or latest.get("started_at")
            summary["last_attempt_result"] = latest.get("result")
        if timer["ActiveState"] != "active" or timer["UnitFileState"] != "enabled":
            return "timer_inactive"
        if (timer["Persistent"] != "no" or service["Restart"] != "no"
                or "OnCalendar=*-*-* 05:00:00 Asia/Shanghai" not in timer["TimersCalendar"]):
            return "schedule_changed"
        config = settings()
        summary["disk_present"] = backup_disk_available(config)
        if not summary["disk_present"]:
            return "backup_disk_missing"
        running = service["ActiveState"] in ("active", "activating", "deactivating")
        retrying = service["SubState"] in ("auto-restart", "auto-restart-queued")
        snapshots = [] if running or retrying else newest_snapshots(config, tag)
        if snapshots:
            summary["latest_snapshot_at"] = snapshots[0]["time"]
        status, snapshot = verdict(now, due, running and not retrying, retrying, receipt, snapshots)
        if snapshot:
            summary["verified_snapshot"] = snapshot["id"][:12]
        return status
    except (KeyError, OSError, TypeError, ValueError, subprocess.SubprocessError):
        return "status_or_repository_unavailable"


if __name__ == "__main__":
    if sys.argv[1:] == ["backup-window"]:
        raise SystemExit(0 if within_backup_window(stamp()) else 1)
    if len(sys.argv) == 2 and sys.argv[1] == "check":
        initialize()
        check()
    elif len(sys.argv) in (2, 3) and sys.argv[1] in ("backup-start", "backup-end"):
        target = sys.argv[2] if len(sys.argv) == 3 else "files"
        if target not in TARGETS:
            raise SystemExit("Unknown backup target")
        initialize()
        invocation(sys.argv[1], target)
    else:
        raise SystemExit("Use check, backup-window, backup-start [files|gitea], or backup-end [files|gitea]")
