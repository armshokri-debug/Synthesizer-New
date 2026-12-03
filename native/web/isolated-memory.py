"""Build the initializer and attachment module from one fixed-memory reactor."""
import hashlib
import pathlib
import sys


def uleb(value):
    result = bytearray()
    while value >= 128:
        result.append((value & 127) | 128)
        value >>= 7
    result.append(value)
    return bytes(result)


def read_uleb(data, at):
    value = 0
    for shift in range(0, 35, 7):
        byte = data[at]
        at += 1
        value |= (byte & 127) << shift
        if byte < 128:
            return value, at
    raise ValueError("Invalid Wasm LEB128")


def section(kind, body):
    return bytes([kind]) + uleb(len(body)) + body


source = pathlib.Path(sys.argv[1])
raw = source.read_bytes()
header = b"\0asm\1\0\0\0"
if not raw.startswith(header):
    raise ValueError("Expected a Wasm v1 module")

sections = []
at = len(header)
while at < len(raw):
    kind, length_start = raw[at], at + 1
    size, start = read_uleb(raw, length_start)
    at = start + size
    if at > len(raw):
        raise ValueError("Truncated Wasm section")
    if kind:
        sections.append((kind, raw[start:at]))

by_kind = dict(sections)
if len(by_kind) != len(sections) or any(kind in by_kind for kind in (2, 8, 12)):
    raise ValueError("Shared handoff requires a self-contained reactor without start or passive data")
if by_kind.get(5) != b"\x01\x01" + uleb(4096) * 2:
    raise ValueError("Shared handoff requires one fixed 256 MiB memory")

# The only per-instance mutable global is the stack pointer. It starts at the
# same address in both instances. Calls in the initializer must have returned
# before any function in the attachment executes.
globals_ = by_kind.get(6, b"")
if not globals_.startswith(b"\x01\x7f\x01\x41") or globals_[-1:] != b"\x0b":
    raise ValueError("Unexpected reactor global layout")
_, end = read_uleb(globals_, 4)
if end != len(globals_) - 1:
    raise ValueError("Unexpected global initializer")

import_memory = section(2, b"\x01\x03env\x06memory\x02\x03" + uleb(4096) * 2)
marker_name = b"mowj.shared.v1"
digest = hashlib.sha256(raw).digest()
for attach, name in ((False, "studio-shared-prepare.wasm"), (True, "studio-shared-attach.wasm")):
    output = bytearray(header)
    for kind, body in sections:
        if kind == 5 or (attach and kind == 11):
            continue
        output.extend(section(kind, body))
        if kind == 1:
            output.extend(import_memory)
    output.extend(section(0, uleb(len(marker_name)) + marker_name + bytes([attach]) + digest))
    source.with_name(name).write_bytes(output)
