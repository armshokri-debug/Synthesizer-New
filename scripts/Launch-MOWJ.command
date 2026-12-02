#!/bin/sh
set -eu
cd "$(dirname "$0")"
exec python3 - <<'PY'
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import webbrowser

root = Path.cwd()
if not (root / "index.html").is_file() or not (root / "shared-studio/studio.wasm").is_file():
    raise SystemExit("Extract the entire MOWJ Studio candidate ZIP first.")
# Keep the origin stable across launches for browser project storage.
try:
    server = ThreadingHTTPServer(("127.0.0.1", 41931),
                                 partial(SimpleHTTPRequestHandler, directory=root))
except OSError as error:
    raise SystemExit(f"Could not start the candidate on local port 41931: {error}")
with server:
    url = "http://127.0.0.1:41931/"
    print(f"MOWJ Studio candidate: {url}", flush=True)
    webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
PY
