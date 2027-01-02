"""Two disposable loopback receivers. No shell, filesystem service or forwarding."""
import hmac
import json
import logging
import os
import re
import shlex
import socket
import sys
import threading
import time

import paramiko

logging.disable(logging.CRITICAL)
with os.fdopen(3, "rb") as private:
    values = json.loads(private.readline(1024))
if len(values) != 2 or not all(isinstance(value, str) and len(value) == 48 for value in values):
    raise ValueError("invalid fixture setup")
lock = threading.Lock()
events = []
first = threading.Event()
second = threading.Event()
stopped = threading.Event()


def emit(target, state):
    with lock:
        events.append([target, state])


class Receiver(paramiko.ServerInterface):
    def __init__(self, index):
        self.index = index
        self.target = "T" + str(index + 1)
        self.request = threading.Event()
        self.marker = None
        self.authenticated = False
        self.opened = False

    def get_allowed_auths(self, username):
        return "password"

    def check_auth_password(self, username, password):
        expected = ("receiver_a", "receiver_b")[self.index]
        valid = hmac.compare_digest(password.encode(), values[self.index].encode())
        if username == expected and valid:
            self.authenticated = True
            emit(self.target, "authenticated")
            return paramiko.AUTH_SUCCESSFUL
        emit(self.target, "denied")
        return paramiko.AUTH_FAILED

    def check_channel_request(self, kind, chanid):
        if self.authenticated and kind == "session" and not self.opened:
            self.opened = True
            return paramiko.OPEN_SUCCEEDED
        return paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    def check_channel_exec_request(self, channel, command):
        # Match the OpenSSH invocation exactly. No request value becomes a
        # command, path, error message or audit payload.
        # Accept only the launcher marker and the original fixed command.
        # No shell evaluation, even for a malformed or extra command.
        try:
            argv = shlex.split(command.decode("ascii"))
        except (UnicodeError, ValueError):
            return False
        if len(argv) != 3 or argv[:2] != ["sh", "-lc"]:
            return False
        launch = re.fullmatch(r"printf '%s\\n' '(coffee-[0-9a-f]{32}:started)'\nprintf (alpha|beta|gamma)", argv[2])
        if not launch or launch[2] not in ({"alpha"}, {"beta","gamma"})[self.index] or self.marker is not None:
            emit(self.target, "unexpected")
            return False
        self.launch = launch[1]
        self.marker = launch[2]
        emit(self.target, "started-" + self.marker)
        self.request.set()
        return True


def serve(listener, index, host_key):
    while not stopped.is_set():
        try:
            sock, _ = listener.accept()
        except socket.timeout:
            continue
        except OSError:
            return
        endpoint = Receiver(index)
        with sock:
            transport = paramiko.Transport(sock)
            try:
                transport.banner_timeout = 5
                transport.auth_timeout = 5
                transport.add_server_key(host_key)
                transport.start_server(server=endpoint)
                channel = transport.accept(timeout=8)
                if channel is None or not endpoint.request.wait(5):
                    continue
                # Paramiko sends CHANNEL_SUCCESS only after returning from
                # check_channel_exec_request. The SSH client uses /dev/null
                # for stdin. Waiting for its EOF on the same transport thread
                # proves the request handler returned and the channel is open.
                channel.settimeout(5)
                if channel.recv(1) or not channel.eof_received or channel.closed:
                    emit(endpoint.target, "invalid-input")
                    continue
                # Both exec requests must have arrived before either can
                # finish. Force B to complete first, without relying on CPU
                # scheduling or a sleep to manufacture concurrent evidence.
                if endpoint.marker == "alpha":
                    first.set()
                    if not second.wait(7):
                        emit(endpoint.target, "timeout")
                        continue
                elif endpoint.marker == "beta" and not first.wait(7):
                    emit(endpoint.target, "timeout")
                    continue
                with channel:
                    channel.sendall((endpoint.launch + "\n" + endpoint.marker).encode("ascii"))
                    channel.send_exit_status(0)
                    channel.shutdown_write()
                    emit(endpoint.target, "completed-" + endpoint.marker)
                    if endpoint.marker == "beta":
                        second.set()
                # Channel close, not just EOF, lets OpenSSH finish. Do not
                # close the socket with an unread client disconnect queued.
                until = time.monotonic() + 2
                while transport.is_active() and time.monotonic() < until:
                    time.sleep(0.01)
            except (EOFError, OSError, paramiko.SSHException) as error:
                if endpoint.authenticated:
                    emit(endpoint.target, "interrupted-" + type(error).__name__)
            finally:
                transport.close()


def send(data):
    print(json.dumps(data), flush=True)


listeners = []
try:
    hosts = []
    for index in range(2):
        key = paramiko.ECDSAKey.generate()
        listener = socket.create_server(("127.0.0.1", 0), backlog=2)
        listener.settimeout(0.5)
        listeners.append(listener)
        hosts.append({"port": listener.getsockname()[1],
                      "key": key.get_name() + " " + key.get_base64()})
        threading.Thread(target=serve, args=(listener, index, key), daemon=True).start()
    send({"hosts": hosts})
    for line in sys.stdin:
        if line != "audit\n":
            break
        with lock:
            send({"events": list(events)})
finally:
    stopped.set()
    for listener in listeners:
        listener.close()
