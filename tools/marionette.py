#!/usr/bin/env python3
"""Minimal Marionette client for the dev Zen (chrome context).

  tools/marionette.py eval 'return gBrowser.tabs.length'   # run chrome JS, print the JSON result
  tools/marionette.py evalf script.js                       # same, from a file
  tools/marionette.py shot out.png                          # screenshot the window
"""
import base64
import json
import os
import socket
import sys

PORT = int(os.environ.get("MARIONETTE_PORT", "2830"))


class Marionette:
    def __init__(self, port=PORT):
        self.sock = socket.create_connection(("127.0.0.1", port), timeout=120)
        self.buf = b""
        self.id = 0
        self._recv()  # server hello
        self.send("WebDriver:NewSession", {"capabilities": {}})
        self.send("Marionette:SetContext", {"value": "chrome"})
        self.send("WebDriver:SetTimeouts", {"script": 300_000})

    def _recv(self):
        while b":" not in self.buf:
            self.buf += self.sock.recv(65536)
        length, rest = self.buf.split(b":", 1)
        length = int(length)
        while len(rest) < length:
            rest += self.sock.recv(65536)
        self.buf = rest[length:]
        return json.loads(rest[:length])

    def send(self, name, params):
        self.id += 1
        data = json.dumps([0, self.id, name, params]).encode()
        self.sock.sendall(str(len(data)).encode() + b":" + data)
        msg = self._recv()
        if msg[2]:
            raise RuntimeError(json.dumps(msg[2], indent=1))
        return msg[3]

    def eval(self, script):
        res = self.send("WebDriver:ExecuteAsyncScript", {
            "script": f"const done = arguments[arguments.length - 1];"
                      f"(async () => {{ {script} }})().then(done, e => done({{__error: String(e) + '\\n' + e.stack}}));",
            "args": [],
        })
        return res.get("value")

    def screenshot(self, path):
        data = self.send("WebDriver:TakeScreenshot", {"full": False})["value"]
        with open(path, "wb") as f:
            f.write(base64.b64decode(data))


def main():
    cmd, arg = sys.argv[1], sys.argv[2]
    m = Marionette()
    if cmd == "eval":
        print(json.dumps(m.eval(arg), indent=1))
    elif cmd == "evalf":
        with open(arg) as f:
            print(json.dumps(m.eval(f.read()), indent=1))
    elif cmd == "shot":
        m.screenshot(arg)
        print(arg)
    else:
        sys.exit(f"unknown command {cmd}")
    m.send("WebDriver:DeleteSession", {})


if __name__ == "__main__":
    main()
