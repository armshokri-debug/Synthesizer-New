"""Copy the pinned QuickJS translation unit and insert benchmark-only arena probes."""
from pathlib import Path
import sys

source, output = map(Path, sys.argv[1:])
text = "extern void sy1_probe_quickjs_arena(void);\n" + source.read_text()
for signature in (
    "static void *js_arena_malloc(JSRuntime *rt, size_t size)",
    "static void *js_arena_realloc(JSRuntime *rt, void *ptr, size_t size)",
):
    marker = signature + "\n{"
    if text.count(marker) != 1:
        raise SystemExit(f"Unexpected QuickJS implementation: {signature}")
    text = text.replace(marker, marker + "\n    sy1_probe_quickjs_arena();", 1)
output.write_text(text)
