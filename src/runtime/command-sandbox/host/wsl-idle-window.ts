/** Runs as the already attested abot UID, in the existing Windows guest's command slice.
 * The volatile record is shared by short-lived Windows owners. flock protects its
 * deadline; a separate POSIX record lock elects the single foreground WSL client.
 */
export const wslIdleWindowProgram = String.raw`
import contextlib, ctypes, errno, fcntl, hashlib, os, re, select, stat, struct, sys, time

window_ns = 600 * 1_000_000_000
confirmation_timeout = 3660
identity_file = "/etc/abot-sandbox-installation"
runtime_root = "/run/user"
root_uid = 0
root_gid = 0

def now():
    return time.clock_gettime_ns(time.CLOCK_BOOTTIME)


# Linux x86_64 and aarch64 use long fields in struct timespec. An absolute
# CLOCK_BOOTTIME wait also expires while the Windows machine is suspended.
class Timespec(ctypes.Structure):
    _fields_ = [("tv_sec", ctypes.c_long), ("tv_nsec", ctypes.c_long)]

def wait_until(deadline):
    sleep = ctypes.CDLL(None).clock_nanosleep
    sleep.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.POINTER(Timespec), ctypes.POINTER(Timespec)]
    sleep.restype = ctypes.c_int
    absolute = Timespec(*divmod(deadline, 1_000_000_000))
    while True:
        result = sleep(time.CLOCK_BOOTTIME, 1, ctypes.byref(absolute), None)  # TIMER_ABSTIME
        if result == 0:
            return
        if result != errno.EINTR:
            raise OSError(result, "idle window wait failed")

def require(condition):
    if not condition:
        raise ValueError("invalid idle window")

def verify_identity(expected_digest):
    fd = os.open(identity_file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == root_uid and info.st_gid == root_gid and
                stat.S_IMODE(info.st_mode) in (0o444, 0o644) and info.st_nlink == 1 and info.st_size == 65)
        marker = os.read(fd, 66)
        require(re.fullmatch(b"[a-f0-9]{64}\n", marker) and hashlib.sha256(marker).hexdigest() == expected_digest)
    finally:
        os.close(fd)

def is_tmpfs(device):
    number = f"{os.major(device)}:{os.minor(device)}".encode()
    with open("/proc/self/mountinfo", "rb") as mounts:
        for line in mounts:
            fields, fs = line.split(b" - ", 1)
            if fields.split()[2] == number and fs.startswith(b"tmpfs "):
                return True
    return False

@contextlib.contextmanager
def deadline_mutex(fd):
    limit = now() + 1_000_000_000
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            if now() >= limit:
                raise
            wait_until(min(limit, now() + 10_000_000))
    try:
        yield
    finally:
        fcntl.flock(fd, fcntl.LOCK_UN)

def read_deadline(fd):
    info = os.fstat(fd)
    require(info.st_nlink == 1 and info.st_size in (0, 8))
    if info.st_size == 0:
        return 0
    deadline, = struct.unpack(">Q", os.pread(fd, 8, 0))
    require(deadline <= now() + window_ns)
    return deadline

def renew_or_hold(fd):
    with deadline_mutex(fd):
        read_deadline(fd)
        deadline = now() + window_ns
        require(os.pwrite(fd, struct.pack(">Q", deadline), 0) == 8)
        try:
            fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB, 1, 0)
        except BlockingIOError:
            return
    while True:
        wait_until(deadline)
        with deadline_mutex(fd):
            deadline = read_deadline(fd)
            if deadline <= now():
                # A racing renewal must either refresh us or win the election.
                fcntl.lockf(fd, fcntl.LOCK_UN, 1, 0)
                return

def main(marker_digest, uid_text):
    uid = int(uid_text)
    require(re.fullmatch("[a-f0-9]{64}", marker_digest) and 0 < uid <= 4294967294 and
            str(uid) == uid_text and os.getuid() == os.geteuid() == uid)
    verify_identity(marker_digest)
    # Only the trusted host owns stdin. EOF revokes an unconfirmed admission.
    ready, _, _ = select.select([0], [], [], confirmation_timeout)
    if not ready or os.read(0, 2) != b"1":
        return
    directory = os.open(os.path.join(runtime_root, uid_text), os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY)
    try:
        info = os.fstat(directory)
        require(info.st_uid == uid and stat.S_IMODE(info.st_mode) == 0o700 and is_tmpfs(info.st_dev))
        fd = os.open("abot-exec-idle-window", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK,
                     0o600, dir_fd=directory)
        try:
            state = os.fstat(fd)
            require(stat.S_ISREG(state.st_mode) and state.st_uid == uid and stat.S_IMODE(state.st_mode) == 0o600)
            renew_or_hold(fd)
        finally:
            os.close(fd)
    finally:
        os.close(directory)

try:
    main(*sys.argv[1:])
except (AttributeError, OSError, ValueError, TypeError, struct.error):
    sys.exit(1)
`;
