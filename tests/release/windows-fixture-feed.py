import http.server
import json
import pathlib
import sys
import time

root = pathlib.Path(sys.argv[1])
valid = (root / "0.1.4.exe").read_bytes()
signature = (root / "0.1.4.exe.sig").read_text().strip()
if not signature or valid[:2] != b"MZ":
    raise ValueError("Expected a signed NSIS PE package")


class Feed(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        mode = next(name for name in ("good", "bad", "initial") if (root / f"mode-{name}").exists())
        if self.path == "/latest.json":
            if mode == "initial":
                self.respond(204)
                return
            if mode not in ("bad", "good"):
                self.respond(500)
                return
            entry = {
                "url": f"http://127.0.0.1:23841/{mode}.exe",
                "signature": signature,
            }
            self.respond(200, json.dumps({
                "version": "0.1.4",
                "notes": "Isolated native update acceptance",
                "platforms": {"windows-x86_64": entry},
            }).encode())
        elif self.path == "/bad.exe":
            self.respond(200, b"Incorrect package body for the real signature")
        elif self.path == "/good.exe":
            self.respond(200, valid)
        else:
            self.respond(404)

    def respond(self, code, data=b""):
        self.send_response(code)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if self.path == "/good.exe":
            for start in range(0, len(data), 128 * 1024):
                self.wfile.write(data[start:start + 128 * 1024])
                self.wfile.flush()
                time.sleep(0.18)
        else:
            self.wfile.write(data)
        with (root / "requests.ndjson").open("a", encoding="utf-8") as log:
            log.write(json.dumps({"path": self.path, "code": code, "bytes": len(data),
                                  "finished": time.time()}) + "\n")

    def log_message(self, *_):
        pass


with http.server.HTTPServer(("127.0.0.1", 23841), Feed) as server:
    (root / "feed-ready.txt").touch()
    server.serve_forever()
