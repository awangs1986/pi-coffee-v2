"""Two disposable SSH endpoints. Only fixed markers, no shell or file access."""
import io
import logging
import os
import socket
import stat
import sys
import threading
import paramiko

logging.disable(logging.CRITICAL)
os.umask(0o077)
client = paramiko.ECDSAKey.generate()
client.write_private_key_file("fixture-client")
both = threading.Barrier(2, timeout=6)


class File(paramiko.SFTPServerInterface):
    def __init__(self, server, *args, **kwargs):
        super().__init__(server, *args, **kwargs)
        self.data = ("from-" + server.label).encode()

    def stat(self, path):
        if path != "/marker":
            return paramiko.SFTP_NO_SUCH_FILE
        attrs = paramiko.SFTPAttributes()
        attrs.st_size = len(self.data)
        attrs.st_mode = stat.S_IFREG | 0o400
        return attrs

    lstat = stat

    def open(self, path, flags, attr):
        if path != "/marker" or flags != os.O_RDONLY:
            return paramiko.SFTP_PERMISSION_DENIED
        handle = paramiko.SFTPHandle(flags)
        handle.readfile = io.BytesIO(self.data)
        handle.stat = lambda: self.stat(path)
        return handle


class FileTransfer(paramiko.SFTPServer):
    def finish_subsystem(self):
        # OpenSSH also checks the SSH channel exit status on EOF.
        if not self.sock.closed:
            self.sock.send_exit_status(0)
        super().finish_subsystem()


class Server(paramiko.ServerInterface):
    def __init__(self, label):
        self.label = label
        self.command = None
        self.ready = threading.Event()

    def get_allowed_auths(self, username):
        return "publickey"

    def check_auth_publickey(self, username, key):
        if username == "fixture" and key == client:
            return paramiko.AUTH_SUCCESSFUL
        return paramiko.AUTH_FAILED

    def check_channel_request(self, kind, chanid):
        if kind == "session" and chanid == 0:
            return paramiko.OPEN_SUCCEEDED
        return paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    def check_channel_exec_request(self, channel, command):
        if command not in (b"pair", b"read", b"lost"):
            return False
        self.command = command
        self.ready.set()
        return True


def serve(listener, label, key):
    while True:
        sock, _ = listener.accept()
        with sock, paramiko.Transport(sock) as transport:
            server = Server(label)
            transport.add_server_key(key)
            transport.set_subsystem_handler("sftp", FileTransfer, File)
            try:
                transport.start_server(server=server)
                channel = transport.accept(6)
                if channel is None:
                    continue
                while transport.is_active() and not server.ready.wait(0.03):
                    pass
                if not server.command:
                    continue
                channel.settimeout(6)
                if channel.recv(1) or not channel.eof_received:
                    continue
                if server.command == b"pair":
                    both.wait()
                if server.command == b"lost":
                    # Record reception, then disconnect before any status.
                    with open("accepted", "a") as receipt:
                        receipt.write(label + "\n")
                    transport.close()
                    continue
                with channel:
                    channel.sendall(label.encode() + b"-" + server.command + b"\n")
                    channel.send_exit_status(0)
                    channel.shutdown_write()
                transport.join(1)
            except (EOFError, OSError, paramiko.SSHException, threading.BrokenBarrierError):
                continue


with open("config", "x") as config, open("hosts", "x") as hosts:
    # Reserve, but do not listen on, a port to distinguish refused transport
    # from the authentication refusal on a live SSH receiver.
    closed = socket.socket()
    closed.bind(("127.0.0.1", 0))
    config.write(f"Host offline\nHostName 127.0.0.1\nPort {closed.getsockname()[1]}\nUser fixture\n")
    for name in ("web-a", "db-b"):
        key = paramiko.ECDSAKey.generate()
        listener = socket.create_server(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        hosts.write(f"[127.0.0.1]:{port} {key.get_name()} {key.get_base64()}\n")
        config.write(f"Host {name}\nHostName 127.0.0.1\nPort {port}\nUser fixture\n")
        threading.Thread(target=serve, args=(listener, name, key), daemon=True).start()
    config.write("Host *\nBatchMode yes\nIdentitiesOnly yes\nIdentityFile ./fixture-client\n"
                 "IdentityAgent none\nStrictHostKeyChecking yes\nUserKnownHostsFile ./hosts\n"
                 "GlobalKnownHostsFile /dev/null\nConnectTimeout 4\n")
print("ready", flush=True)
sys.stdin.read()
