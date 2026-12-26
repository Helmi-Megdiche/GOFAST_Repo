#!/usr/bin/env python3
"""The screen of the T59 proof: a WebSocket client of /v1/live, standard library only.

screen.py <http(s) url> <origin>, with the Cookie header value on stdin (never on the command line).
It answers pings, prints each text message on one line, "refused <status>" when there is no 101, and
"closed <code>" at the end (1006: the connection dropped without a close frame). Loopback only; the
certificate is not verified (Caddy's own). It stops by itself after 15 minutes.
"""
import base64
import os
import socket
import ssl
import struct
import sys
import time
from urllib.parse import urlsplit

LIMIT_SECONDS = 15 * 60
HOSTS = ("localhost", "127.0.0.1")
TEXT, CONTINUATION, CLOSE, PING, PONG = 1, 0, 8, 9, 10


def say(line):
    print(line.replace("\r", " ").replace("\n", " "), flush=True)


class Stream:
    """The socket and the bytes already read from it: the first frames may come with the 101 answer."""

    def __init__(self, sock):
        self.sock = sock
        self.buffer = b""
        self.deadline = time.monotonic() + LIMIT_SECONDS

    def more(self):
        left = self.deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError
        self.sock.settimeout(left)
        data = self.sock.recv(65536)
        if not data:
            raise ConnectionError
        self.buffer += data

    def take(self, n):
        while len(self.buffer) < n:
            self.more()
        data, self.buffer = self.buffer[:n], self.buffer[n:]
        return data

    def head(self):
        while b"\r\n\r\n" not in self.buffer:
            if len(self.buffer) > 65536:
                raise ConnectionError
            self.more()
        head, self.buffer = self.buffer.split(b"\r\n\r\n", 1)
        return head

    def frame(self):
        first, second = self.take(2)
        length = second & 0x7F
        if length == 126:
            length = struct.unpack(">H", self.take(2))[0]
        elif length == 127:
            length = struct.unpack(">Q", self.take(8))[0]
        if length > 1 << 20:
            raise ConnectionError
        return bool(first & 0x80), first & 0x0F, self.take(length)

    def send(self, opcode, data):
        """A client's frame is masked. Only control frames are sent, so the length fits in one byte."""
        mask = os.urandom(4)
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
        self.sock.sendall(bytes([0x80 | opcode, 0x80 | len(data)]) + mask + masked)


def connect(url, origin, cookie):
    """The open stream, or None after "refused <status>" (000: no answer at all)."""
    secure = url.scheme == "https"
    port = url.port or (443 if secure else 80)
    try:
        sock = socket.create_connection((url.hostname, port), timeout=20)
        if secure:
            context = ssl.create_default_context()
            context.check_hostname = False
            context.verify_mode = ssl.CERT_NONE
            sock = context.wrap_socket(sock, server_hostname=url.hostname)
        stream = Stream(sock)
        request = [
            f"GET {url.path or '/'} HTTP/1.1",
            f"Host: {url.hostname}:{port}",
            "Upgrade: websocket",
            "Connection: Upgrade",
            f"Sec-WebSocket-Key: {base64.b64encode(os.urandom(16)).decode()}",
            "Sec-WebSocket-Version: 13",
            f"Origin: {origin}",
            f"Cookie: {cookie}",
            "User-Agent: t59-screen",
            "Accept: */*",
        ]
        sock.sendall(("\r\n".join(request) + "\r\n\r\n").encode())
        status = stream.head().split(b"\r\n", 1)[0].split()[1].decode()
    except (OSError, IndexError, UnicodeError):
        say("refused 000")
        return None
    if status != "101":
        say(f"refused {status}")
        return None
    return stream


def listen(stream):
    """Prints the messages until the connection ends; returns the close code."""
    message, kind = b"", None
    try:
        while True:
            final, opcode, data = stream.frame()
            if opcode == PING:
                stream.send(PONG, data)
            elif opcode == CLOSE:
                code = struct.unpack(">H", data[:2])[0] if len(data) >= 2 else 1005
                try:
                    stream.send(CLOSE, data[:2])
                except OSError:
                    pass
                return code
            elif opcode != PONG:
                if opcode != CONTINUATION:
                    message, kind = b"", opcode
                message += data
                if final:
                    if kind == TEXT:
                        say(message.decode("utf-8", "replace"))
                    message = b""
    except TimeoutError:  # our own limit; before OSError, its parent
        return 1000
    except OSError:
        return 1006


def main(argv):
    if len(argv) != 3:
        print("usage: screen.py <http(s) url> <origin>, the Cookie value on stdin", file=sys.stderr)
        return 64
    url, origin = urlsplit(argv[1]), argv[2]
    if url.scheme not in ("http", "https") or url.hostname not in HOSTS:
        print("screen.py: refused: loopback only", file=sys.stderr)
        return 2
    cookie = sys.stdin.readline().rstrip("\r\n")
    stream = connect(url, origin, cookie)
    if stream is not None:
        say(f"closed {listen(stream)}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
