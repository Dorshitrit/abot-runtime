// Linux UAPI syscall_64.tbl (x86-64) and asm-generic/unistd.h (AArch64).
// Everything outside these two native ABIs and the explicitly granted calls is denied.
export type LinuxSandboxArch = "x64" | "arm64";
type Syscall = readonly [name: string, x64: number | null, arm64: number | null];
const ordinary: readonly Syscall[] = [
  ["read", 0, 63], ["write", 1, 64], ["open", 2, null], ["close", 3, 57],
  ["stat", 4, null], ["fstat", 5, 80], ["lstat", 6, null], ["poll", 7, null],
  ["lseek", 8, 62], ["mmap", 9, 222], ["mprotect", 10, 226], ["munmap", 11, 215], ["brk", 12, 214],
  ["rt_sigaction", 13, 134], ["rt_sigprocmask", 14, 135], ["rt_sigreturn", 15, 139],
  ["pread64", 17, 67], ["pwrite64", 18, 68], ["readv", 19, 65], ["writev", 20, 66],
  ["access", 21, null], ["pipe", 22, null], ["select", 23, null], ["sched_yield", 24, 124],
  ["mremap", 25, 216], ["msync", 26, 227], ["mincore", 27, 232], ["madvise", 28, 233],
  ["dup", 32, 23], ["dup2", 33, null], ["nanosleep", 35, 101], ["getitimer", 36, 102],
  ["alarm", 37, null], ["setitimer", 38, 103], ["getpid", 39, 172], ["sendfile", 40, 71],
  ["fork", 57, null], ["vfork", 58, null], ["execve", 59, 221], ["exit", 60, 93],
  ["wait4", 61, 260], ["kill", 62, 129], ["uname", 63, 160], ["fcntl", 72, 25],
  ["flock", 73, 32], ["fsync", 74, 82], ["fdatasync", 75, 83],
  ["truncate", 76, 45], ["ftruncate", 77, 46], ["getdents", 78, null],
  ["getcwd", 79, 17], ["chdir", 80, 49], ["fchdir", 81, 50], ["rename", 82, null],
  ["mkdir", 83, null], ["rmdir", 84, null], ["creat", 85, null], ["link", 86, null],
  ["unlink", 87, null], ["symlink", 88, null], ["readlink", 89, null], ["chmod", 90, null],
  ["fchmod", 91, 52], ["umask", 95, 166], ["gettimeofday", 96, 169], ["getrlimit", 97, 163],
  ["getrusage", 98, 165], ["times", 100, 153], ["getuid", 102, 174], ["getgid", 104, 176],
  ["geteuid", 107, 175], ["getegid", 108, 177], ["setpgid", 109, 154], ["getppid", 110, 173],
  ["getpgrp", 111, null], ["setsid", 112, 157], ["getgroups", 115, 158],
  ["getresuid", 118, 148], ["getresgid", 120, 150], ["getpgid", 121, 155],
  ["getsid", 124, 156], ["sigaltstack", 131, 132], ["statfs", 137, 43], ["fstatfs", 138, 44],
  ["getpriority", 140, 141], ["sched_getparam", 143, 121], ["sched_getscheduler", 145, 120],
  ["arch_prctl", 158, null], ["setrlimit", 160, 164], ["gettid", 186, 178],
  ["time", 201, null], ["futex", 202, 98], ["sched_getaffinity", 204, 123],
  ["getdents64", 217, 61], ["set_tid_address", 218, 96], ["restart_syscall", 219, 128],
  ["clock_gettime", 228, 113], ["clock_getres", 229, 114], ["clock_nanosleep", 230, 115],
  ["exit_group", 231, 94], ["epoll_wait", 232, null], ["epoll_ctl", 233, 21], ["tgkill", 234, 131],
  ["waitid", 247, 95], ["openat", 257, 56], ["mkdirat", 258, 34],
  ["newfstatat", 262, 79], ["unlinkat", 263, 35], ["renameat", 264, 38], ["linkat", 265, 37],
  ["symlinkat", 266, 36], ["readlinkat", 267, 78], ["fchmodat", 268, 53], ["faccessat", 269, 48],
  ["pselect6", 270, 72], ["ppoll", 271, 73], ["set_robust_list", 273, 99],
  ["epoll_pwait", 281, 22], ["utimensat", 280, 88], ["timerfd_create", 283, 85],
  ["fallocate", 285, 47], ["timerfd_settime", 286, 86], ["timerfd_gettime", 287, 87],
  ["eventfd2", 290, 19], ["epoll_create1", 291, 20], ["dup3", 292, 24], ["pipe2", 293, 59],
  ["preadv", 295, 69], ["pwritev", 296, 70], ["prlimit64", 302, 261], ["getcpu", 309, 168],
  ["renameat2", 316, 276], ["getrandom", 318, 278], ["copy_file_range", 326, 285],
  ["preadv2", 327, 286], ["pwritev2", 328, 287], ["statx", 332, 291], ["rseq", 334, 293],
  ["close_range", 436, 436], ["openat2", 437, 437], ["faccessat2", 439, 439],
  ["epoll_pwait2", 441, 441], ["futex_waitv", 449, 449], ["fchmodat2", 452, 452],
];

const load = 0x20, jumpEqual = 0x15, jumpSet = 0x45, ret = 0x06;
export const seccompVerdict = { allow: 0x7fff0000, kill: 0x80000000, unavailable: 0x00050026 } as const;
type Instruction = [op: number, yes: number, no: number, arg: number];

export function linuxSeccomp(arch: LinuxSandboxArch): Buffer {
  const x64 = arch === "x64";
  const { allow, kill, unavailable } = seccompVerdict;
  const instructions: Instruction[] = [
    [load, 0, 0, 4], [jumpEqual, 1, 0, x64 ? 0xc000003e : 0xc00000b7], [ret, 0, 0, kill],
    [load, 0, 0, 0], [jumpSet, 0, 1, 0x40000000], [ret, 0, 0, kill],
  ];
  for (const [, amd64, aarch64] of ordinary) {
    const syscall = x64 ? amd64 : aarch64;
    if (syscall !== null) instructions.push([jumpEqual, 0, 1, syscall], [ret, 0, 0, allow]);
  }
  function restricted(syscall: number, args: [offset: number, values: number[]][]) {
    const checks: Instruction[] = [];
    for (const [offset, values] of args) {
      checks.push([load, 0, 0, offset]);
      values.forEach((value, i) => checks.push([jumpEqual, values.length - i, 0, value]));
      checks.push([ret, 0, 0, unavailable]);
    }
    checks.push([ret, 0, 0, allow]);
    instructions.push([jumpEqual, 0, checks.length, syscall], ...checks);
  }
  // PR_SET_NAME / GET_NAME and GET_DUMPABLE. Keep PR_SET_PDEATHSIG under launcher control.
  restricted(x64 ? 157 : 167, [[16, [15, 16, 3]]]);
  // FIONREAD, FIONBIO, TIOCGWINSZ and TCGETS. No terminal is mounted.
  // FIONCLEX and FIOCLEX only set a descriptor's close-on-exec flag, as the allowed fcntl does.
  // CPython uses them on a script file it opens and treats "unavailable" as a failed open.
  restricted(x64 ? 16 : 29, [[24, [0x541b, 0x5421, 0x5413, 0x5401, 0x5450, 0x5451]]]);
  // libuv constructs child stdio with an unnamed AF_UNIX stream pair.
  // Accept protocol 0 and the close-on-exec/nonblocking flags used on Linux.
  const stream = 1, nonblock = 0x800, cloexec = 0x80000;
  restricted(x64 ? 53 : 199, [[16, [1]], [24, [stream, stream | nonblock, stream | cloexec, stream | nonblock | cloexec]], [32, [0]]]);
  // libuv half-closes a writable pipe to deliver EOF. Its local endpoint may
  // have any FD. SHUT_WR only relinquishes writes on an already-open stream.
  restricted(x64 ? 48 : 210, [[24, [1]]]);
  // A child Node process classifies all three inherited stdio pipes using
  // getsockname and SO_TYPE. Grant only this metadata on stdio.
  restricted(x64 ? 51 : 204, [[16, [0, 1, 2]]]);
  restricted(x64 ? 55 : 209, [[16, [0, 1, 2]], [24, [1]], [32, [3]]]);
  // fork/vfork/POSIX threads, without namespace or parent reassignment flags.
  const cloneFlags = 0xff | 0x100 | 0x200 | 0x400 | 0x800 | 0x4000 | 0x10000 |
    0x40000 | 0x80000 | 0x100000 | 0x200000 | 0x1000000;
  instructions.push([jumpEqual, 0, 3, x64 ? 56 : 220], [load, 0, 0, 16],
    [jumpSet, 1, 0, (~cloneFlags) >>> 0], [ret, 0, 0, allow], [ret, 0, 0, unavailable]);
  const program = Buffer.alloc(instructions.length * 8);
  instructions.forEach(([op, yes, no, arg], index) => {
    const offset = index * 8;
    program.writeUInt16LE(op, offset);
    program[offset + 2] = yes;
    program[offset + 3] = no;
    program.writeUInt32LE(arg, offset + 4);
  });
  return program;
}
