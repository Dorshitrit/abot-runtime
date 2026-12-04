import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { endianness, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { nodeChildReadinessCode } from "../command-sandbox/bridge/guest-readiness.js";
import { linuxSeccomp } from "../command-sandbox/linux/seccomp.js";

const supported = process.platform === "linux" && process.getuid?.() !== 0 &&
  (process.arch === "x64" || process.arch === "arm64") && endianness() === "LE";

// Linux UAPI struct sock_fprog. ctypes is part of the Ubuntu system Python.
// The child installs the exact runtime filter on itself, then execs the trusted probe.
const installFilter = `
import base64, ctypes as c, os, sys

class Filter(c.Structure):
    _fields_ = [("code", c.c_uint16), ("jt", c.c_uint8), ("jf", c.c_uint8), ("k", c.c_uint32)]

class Program(c.Structure):
    _fields_ = [("len", c.c_uint16), ("filter", c.POINTER(Filter))]

raw = base64.b64decode(sys.argv[1], validate=True)
filters = (Filter * (len(raw) // c.sizeof(Filter))).from_buffer_copy(raw)
program = Program(len(filters), filters)
prctl = c.CDLL(None, use_errno=True).prctl
prctl.argtypes = [c.c_int, c.c_ulong, c.c_void_p, c.c_ulong, c.c_ulong]
prctl.restype = c.c_int
# PR_SET_NO_NEW_PRIVS, then PR_SET_SECCOMP with SECCOMP_MODE_FILTER.
for option, value, pointer in [(38, 1, None), (22, 2, c.byref(program))]:
    if prctl(option, value, pointer, 0, 0) != 0:
        raise OSError(c.get_errno(), "could not install unprivileged Linux test filter")
os.execv(sys.argv[2], [sys.argv[2], "-e", sys.argv[3]])
`;

test.skipIf(!supported)("the Linux kernel filter admits a Node child stdin/EOF/stdout round trip", async () => {
  const directory = await mkdtemp(join(tmpdir(), "abot-node-stdio-"));
  try {
    const filter = linuxSeccomp(process.arch === "x64" ? "x64" : "arm64");
    // GNU timeout owns the test process group, including the Node grandchild.
    const {stdout, stderr} = await promisify(execFile)("/usr/bin/timeout", [
      "--kill-after=1s", "5s", "/usr/bin/python3", "-I", "-S", "-c", installFilter,
      filter.toString("base64"), process.execPath, nodeChildReadinessCode,
    ], {cwd: directory, env: {LANG: "C"}, encoding: "utf8", timeout: 8000, killSignal: "SIGKILL", maxBuffer: 8192});
    expect(stdout).toBe("child-ready\n");
    expect(stderr).toBe("");
  } finally { await rm(directory, {force: true, recursive: true}); }
}, 10_000);
