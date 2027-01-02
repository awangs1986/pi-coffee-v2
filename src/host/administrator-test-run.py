"""Task-local Linux child cleanup. Host admission and maintenance policy stay in Host."""
import base64
import ctypes
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys
import tempfile
import time
from contextlib import ExitStack

LIVE_LIMIT = 16 * 1024


def require(value):
    if not value:
        raise ValueError()


def private_json(path, limit, bind_name=False):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
        s = os.fstat(f.fileno())
        require(stat.S_ISREG(s.st_mode) and s.st_uid == os.getuid() and s.st_nlink == 1
                and stat.S_IMODE(s.st_mode) == 0o600 and s.st_size <= limit)
        data = f.read(limit + 1)
        require(len(data) <= limit)
        if bind_name:
            require(path.parent.name == 'coffee-test-' + hashlib.sha256(data).hexdigest())
        value = json.loads(data)
        require(isinstance(value, dict))
        return value, s


def process_identity(pid):
    text = Path(f'/proc/{pid}/stat').read_text()
    fields = text[text.rindex(')') + 2:].split()
    require(fields[0] not in ('Z', 'X'))
    return int(fields[1]), fields[19]


def lease(root):
    s = root.lstat()
    require(root.resolve() == root
            and stat.S_ISDIR(s.st_mode) and s.st_uid == os.getuid() and stat.S_IMODE(s.st_mode) == 0o700)
    value, original = private_json(root / '.live', LIVE_LIMIT, bind_name=True)
    require(all(type(value[k]) is int and value[k] > 0 for k in ('pid', 'fd', 'nativePid', 'expiresAt')))
    owner, native = value['pid'], value['nativePid']
    deadline = time.monotonic() + value['expiresAt'] / 1000 - time.time()
    ancestor = os.getppid()
    while ancestor != native:
        require(ancestor > 1)
        ancestor = process_identity(ancestor)[0]

    def check():
        current, info = private_json(root / '.live', LIVE_LIMIT, bind_name=True)
        require(current == value and os.path.samestat(info, original)
                and os.path.samestat(root.lstat(), s)
                and os.path.samestat(os.stat(f"/proc/{owner}/fd/{value['fd']}"), s)
                and process_identity(owner)[1] == value['birth']
                and process_identity(native)[1] == value['nativeBirth']
                and time.monotonic() < deadline and time.time() * 1000 < value['expiresAt'])
    check()
    return check, value.get('codex')


def configured_path(name, executable=False):
    path = Path(name)
    require(path.is_absolute() and str(path.resolve(strict=True)) == name
            and ':' not in name and not any(ord(c) < 32 for c in name))
    s = path.lstat()
    require(s.st_uid in (0, os.getuid()) and not s.st_mode & 0o022)
    require((stat.S_ISREG(s.st_mode) and os.access(path, os.X_OK))
            if executable else stat.S_ISDIR(s.st_mode))
    return path


def login(home):
    s = home.lstat()
    require(s.st_uid == os.getuid())
    # Only the login bound by Host may supply credentials, even when missing.
    stored, _ = private_json(home / 'auth.json', 131072)
    key = stored.get('OPENAI_API_KEY')
    if isinstance(key, str) and key.strip() and stored.get('auth_mode', 'apikey') == 'apikey':
        return {'auth_mode': 'apikey', 'OPENAI_API_KEY': key}
    require(not key and stored.get('auth_mode', 'chatgpt') in ('chatgpt', 'chatgptAuthTokens'))
    tokens = stored['tokens']
    access, account = tokens['access_token'], tokens['account_id']
    require(isinstance(account, str) and account and re.fullmatch(r'[\w-]+\.[\w-]+\.[\w-]+', access))
    claims = json.loads(base64.urlsafe_b64decode(access.split('.')[1] + '==='))
    # Reject stale or mismatched logins. Only the provider authenticates the token.
    require(type(claims['exp']) is int and claims['exp'] > time.time() + 60
            and claims['https://api.openai.com/auth']['chatgpt_account_id'] == account)
    # Match Codex's external access-token mode. Its refresh_token string is
    # mandatory but empty. Never send a refresh token or the original ID token.
    return {'auth_mode': 'chatgptAuthTokens', 'OPENAI_API_KEY': None,
            'tokens': {'id_token': access, 'access_token': access, 'account_id': account, 'refresh_token': ''},
            'last_refresh': datetime.datetime.now(datetime.timezone.utc).isoformat()}


def codex(args, env, home, cleanup, launch):
    options = []
    while len(args) > 1:
        option = args.pop(0)
        require(option in ('--model', '-m', '--json'))
        options.append(option)
        if option != '--json':
            model = args.pop(0)
            require(re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,127}', model))
            options.append(model)
    require(args and args[0].strip() and not args[0].startswith('-')
            and args[0].lower() not in ('resume', 'review'))
    # Resolve neither the CLI nor the account from the calling shell.
    require(isinstance(launch, dict))
    cli = configured_path(launch['cli'], executable=True)
    source = configured_path(launch['home'])
    node_dir = configured_path(launch['nodeDir'])
    env['PATH'] = f"{node_dir}:{env['PATH']}"
    config = home / '.codex'
    config.mkdir(mode=0o700)
    env.update(CODEX_HOME=str(config), CODEX_SQLITE_HOME=str(config))
    # Only this process owns the descriptor. Closing it invalidates the link
    # even if the shell disappears. No token is persisted in the work tree.
    fd = os.memfd_create('test-login', os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
    cleanup.callback(os.close, fd)
    data = json.dumps(login(source)).encode()
    require(os.write(fd, data) == len(data))
    os.fchmod(fd, 0o400)
    fcntl.fcntl(fd, fcntl.F_ADD_SEALS, fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW
                | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL)
    directory = os.open(config, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    cleanup.callback(os.close, directory)
    target = f'/proc/{os.getpid()}/fd/{fd}'
    os.symlink(target, 'auth.json', dir_fd=directory)
    def unlink():
        if os.readlink('auth.json', dir_fd=directory) == target:
            os.unlink('auth.json', dir_fd=directory)
    cleanup.callback(unlink)
    return [str(cli), 'exec', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config',
            '--sandbox', 'workspace-write', '-c', 'cli_auth_credentials_store="file"', *options, *args]


def drain():
    # Single-threaded subreaper. A setsid/double-fork child becomes ours on
    # its parent's exit. Reap and rescan until the kernel confirms ECHILD.
    children = Path(f'/proc/self/task/{os.getpid()}/children')
    start = time.monotonic()
    while True:
        try:
            while os.waitpid(-1, os.WNOHANG)[0]:
                pass
        except ChildProcessError:
            return
        elapsed = time.monotonic() - start
        require(elapsed < 4)
        for pid in children.read_text().split():
            try:
                fd = os.pidfd_open(int(pid))
                try:
                    # waitid verifies direct ownership of this exact process.
                    if os.waitid(os.P_PIDFD, fd, os.WEXITED | os.WNOHANG | os.WNOWAIT) is None:
                        signal.pidfd_send_signal(fd, signal.SIGTERM if elapsed < .2 else signal.SIGKILL)
                finally:
                    os.close(fd)
            except (ProcessLookupError, ChildProcessError):
                continue
        time.sleep(.01)


def main(cleanup):
    root, action, *args = sys.argv[1:]
    root = Path(root)
    os.umask(0o077)
    check, launch = lease(root)
    if action == 'check' and not args:
        print('active')
        return 0
    require(action in ('run', 'codex') and args)
    require(hasattr(os, 'P_PIDFD') and hasattr(signal, 'pidfd_send_signal'))
    prctl = ctypes.CDLL(None).prctl
    require(prctl(36, 1, 0, 0, 0) == 0)  # PR_SET_CHILD_SUBREAPER
    watcher = os.getpid()

    def bind_child():
        # Single-threaded child before exec. Close the fork-to-prctl race too.
        if prctl(1, signal.SIGKILL, 0, 0, 0) != 0 or os.getppid() != watcher:  # PR_SET_PDEATHSIG
            os._exit(125)
    stopped = False

    def stop(_number, _frame):
        nonlocal stopped
        stopped = True

    for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(number, stop)
    work = root / 'work'
    work.mkdir(mode=0o700, exist_ok=True)
    require(work.resolve() == work and work.is_dir() and work.stat().st_uid == os.getuid()
            and not work.stat().st_mode & 0o077)
    home = Path(tempfile.mkdtemp(dir=root, prefix='home-'))
    temp = home / 'tmp'
    temp.mkdir(mode=0o700)
    env = dict(HOME=str(home), TMPDIR=str(temp), TMP=str(temp), TEMP=str(temp),
               LANG='C.UTF-8', PATH='/usr/local/bin:/usr/bin:/bin')
    if action == 'codex':
        work = home / 'work'
        work.mkdir(mode=0o700)
        args = codex(args, env, home, cleanup, launch)
    check()
    require(not stopped)
    # A non-interactive codex exec also reads piped stdin. Never inherit the
    # caller's prompt stream or wait for a shell whose pipe stays open.
    child = subprocess.Popen(args, cwd=work, env=env, stdin=subprocess.DEVNULL if action == 'codex' else None,
                             start_new_session=True, preexec_fn=bind_child)
    try:
        while not stopped:
            check()
            code = child.poll()
            if code is not None:
                return code if code >= 0 else 128 - code
            time.sleep(.05)
        return 125
    finally:
        drain()


if __name__ == '__main__':
    try:
        with ExitStack() as cleanup:
            sys.exit(main(cleanup))
    except Exception:
        print('Host test unavailable. Verify the live task, command and existing model login.', file=sys.stderr)
        sys.exit(125)
