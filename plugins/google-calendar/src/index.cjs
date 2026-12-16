// GENERATED FILE - DO NOT EDIT.
// Source: plugins/google-calendar/source/index.ts
// Run "npm run build:plugins" after editing plugin source.
"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __commonJS = (cb, mod) => function __require() {
  try {
    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
  } catch (e) {
    throw mod = 0, e;
  }
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// plugins/gmail/account/connection-lock.cjs
var require_connection_lock = __commonJS({
  "plugins/gmail/account/connection-lock.cjs"(exports2, module2) {
    "use strict";
    var fs = require("node:fs");
    var { join } = require("node:path");
    var { randomUUID } = require("node:crypto");
    var { setTimeout: delay } = require("node:timers/promises");
    function removeEmptyDirectory(path) {
      try {
        fs.rmdirSync(path);
      } catch (error) {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
      }
    }
    function release(directory, marker) {
      try {
        fs.unlinkSync(join(directory, marker));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      removeEmptyDirectory(directory);
    }
    function retireDeadOwner(directory) {
      let entries;
      try {
        if (!fs.lstatSync(directory).isDirectory()) throw new Error("gmail_connection_lock_invalid");
        entries = fs.readdirSync(directory);
      } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      if (!entries.length) return removeEmptyDirectory(directory);
      const match = /^(\d+)-[a-f0-9-]{36}$/.exec(entries[0]);
      if (entries.length !== 1 || !match) throw new Error("gmail_connection_lock_invalid");
      try {
        process.kill(Number(match[1]), 0);
      } catch (error) {
        if (error.code === "ESRCH") return release(directory, entries[0]);
        if (error.code !== "EPERM") throw error;
      }
    }
    async function withConnectionLock(directory, action) {
      const lock = join(directory, "mutation.lock");
      const candidate = fs.mkdtempSync(join(directory, ".candidate-"));
      const marker = process.pid + "-" + randomUUID();
      let claimed = false;
      try {
        fs.writeFileSync(join(candidate, marker), "", { flag: "wx", mode: 384 });
        const deadline = Date.now() + 1e4;
        while (!claimed) {
          try {
            fs.renameSync(candidate, lock);
            claimed = true;
          } catch (error) {
            if (!["ENOTEMPTY", "EEXIST", "EPERM", "EACCES"].includes(error.code)) throw error;
            retireDeadOwner(lock);
            if (Date.now() >= deadline) throw new Error("gmail_connection_busy");
            await delay(10);
          }
        }
        return await action();
      } finally {
        release(claimed ? lock : candidate, marker);
      }
    }
    module2.exports = { withConnectionLock };
  }
});

// plugins/gmail/account/windows-private-access.cjs
var require_windows_private_access = __commonJS({
  "plugins/gmail/account/windows-private-access.cjs"(exports2, module2) {
    "use strict";
    var { execFile } = require("node:child_process");
    var { win32 } = require("node:path");
    var { promisify } = require("node:util");
    var execute = promisify(execFile);
    var script = String.raw`
$ErrorActionPreference = 'Stop'
$env:PSModulePath = "$PSHOME\Modules"
$PSModuleAutoLoadingPreference = 'None'
$path = $env:ABOT_GMAIL_PRIVATE_PATH
$root = [IO.Path]::GetPathRoot($path)
if ($root -notmatch '^[A-Za-z]:\\$' -or ([IO.DriveInfo]::new($root)).DriveFormat -ne 'NTFS') { exit 1 }
for ($cursor = $path; $cursor; $cursor = [IO.Path]::GetDirectoryName($cursor)) {
  if (([IO.File]::GetAttributes($cursor) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { exit 1 }
}
$token = [Security.Principal.WindowsIdentity]::GetCurrent()
$identity = $token.User
$isDir = ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::Directory) -ne 0
$item = if ($isDir) { [IO.DirectoryInfo]::new($path) } else { [IO.FileInfo]::new($path) }
$inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
if ($env:ABOT_GMAIL_INIT_ACL -eq 'directory') {
  if (-not $isDir) { exit 1 }
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($identity)
  $acl.SetAccessRuleProtection($true, $false)
  $rule = [Security.AccessControl.FileSystemAccessRule]::new($identity, 'FullControl', $inherit, 'None', 'Allow')
  $acl.AddAccessRule($rule)
  $item.SetAccessControl($acl)
}
$acl = $item.GetAccessControl()
if ($env:ABOT_GMAIL_INIT_ACL -eq 'credential') {
  if ($isDir -or $item.Length -ne 0) { exit 1 }
  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
  if ($owner -ne $identity.Value) {
    if ($owner -ne $token.Owner.Value) { exit 1 }
    $acl.SetOwner($identity)
    $item.SetAccessControl($acl)
    $acl = $item.GetAccessControl()
  }
}
if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $identity.Value) { exit 1 }
$rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
if ($rules.Count -ne 1) { exit 1 }
$rule = $rules[0]
if ($rule.IdentityReference.Value -ne $identity.Value -or $rule.AccessControlType -ne 'Allow' -or $rule.FileSystemRights -ne 'FullControl') { exit 1 }
if ($isDir -and (-not $acl.AreAccessRulesProtected -or $rule.InheritanceFlags -ne $inherit -or $rule.PropagationFlags -ne 'None')) { exit 1 }
`;
    async function verifyWindowsPrivateAccess(path, initialize = "") {
      if (process.platform !== "win32") return;
      const SystemRoot = process.env.SystemRoot || "C:\\Windows";
      if (!/^[A-Z]:\\/i.test(SystemRoot)) throw new Error("gmail_private_storage_unavailable");
      const system32 = win32.join(SystemRoot, "System32");
      try {
        await execute(
          win32.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe"),
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
          {
            env: { SystemRoot, PATH: system32, ABOT_GMAIL_PRIVATE_PATH: path, ABOT_GMAIL_INIT_ACL: initialize },
            windowsHide: true,
            timeout: 1e4,
            maxBuffer: 16384
          }
        );
      } catch {
        throw new Error("gmail_private_storage_unavailable");
      }
    }
    module2.exports = { verifyWindowsPrivateAccess };
  }
});

// plugins/gmail/account/private-storage.cjs
var require_private_storage = __commonJS({
  "plugins/gmail/account/private-storage.cjs"(exports2, module2) {
    "use strict";
    var fs = require("node:fs");
    var { dirname, join } = require("node:path");
    var { randomUUID } = require("node:crypto");
    var { verifyWindowsPrivateAccess } = require_windows_private_access();
    var storageError = () => new Error("gmail_private_storage_unavailable");
    var isMissing = (error) => error?.code === "ENOENT";
    function ownerMatches(info) {
      return process.platform === "win32" || Number(info.uid) === process.getuid();
    }
    function requireDirectory(path, privateDirectory2) {
      const info = fs.lstatSync(path);
      if (!info.isDirectory() || !ownerMatches(info)) throw storageError();
      if (process.platform !== "win32" && info.mode & (privateDirectory2 ? 63 : 18)) throw storageError();
    }
    function installDirectory(path, mode) {
      try {
        fs.mkdirSync(path, { mode });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
    function assertPrivateDirectory(directory) {
      requireDirectory(dirname(directory), false);
      requireDirectory(directory, true);
    }
    function connectionDirectoryPath(root, directoryName) {
      return join(fs.realpathSync(root), ".runtime", directoryName);
    }
    async function privateDirectory(root, create, directoryName) {
      const directory = connectionDirectoryPath(root, directoryName);
      const runtime = dirname(directory);
      if (create) installDirectory(runtime, 448);
      try {
        requireDirectory(runtime, false);
      } catch (error) {
        if (!create && isMissing(error)) return void 0;
        throw error;
      }
      try {
        requireDirectory(directory, true);
      } catch (error) {
        if (!isMissing(error)) throw error;
        if (!create) return void 0;
        if (process.platform === "win32") {
          const candidate = fs.mkdtempSync(join(runtime, "." + directoryName + "-private-"));
          try {
            await verifyWindowsPrivateAccess(candidate, "directory");
            try {
              fs.renameSync(candidate, directory);
            } catch (conflict) {
              if (!["EEXIST", "EPERM", "EACCES", "ENOTEMPTY"].includes(conflict.code)) throw conflict;
            }
          } finally {
            try {
              fs.rmdirSync(candidate);
            } catch (failure) {
              if (!isMissing(failure)) throw failure;
            }
          }
        } else installDirectory(directory, 448);
        requireDirectory(directory, true);
      }
      await verifyWindowsPrivateAccess(directory);
      return directory;
    }
    function requirePrivateFile(info) {
      if (!info.isFile() || info.nlink !== 1 || !ownerMatches(info)) throw storageError();
      if (process.platform !== "win32" && info.mode & 63) throw storageError();
      if (info.size > 32768) throw storageError();
    }
    function privateDescriptorInfo(fd, named) {
      const opened = fs.fstatSync(fd);
      requirePrivateFile(opened);
      if (named.dev !== opened.dev || named.ino !== opened.ino) throw storageError();
      return opened;
    }
    function readPrivateJson(path) {
      const before = fs.lstatSync(path);
      requirePrivateFile(before);
      const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
      const fd = fs.openSync(path, flags);
      try {
        const info = privateDescriptorInfo(fd, before);
        const buffer = Buffer.alloc(info.size);
        if (fs.readSync(fd, buffer, 0, buffer.length, 0) !== buffer.length) throw storageError();
        try {
          return JSON.parse(buffer.toString("utf8"));
        } catch {
          throw storageError();
        } finally {
          buffer.fill(0);
        }
      } finally {
        fs.closeSync(fd);
      }
    }
    function writePrivateJson(fd, value) {
      const raw = JSON.stringify(value);
      if (Buffer.byteLength(raw) > 32768) throw storageError();
      fs.writeFileSync(fd, raw);
      fs.fsyncSync(fd);
    }
    async function createPrivateCredentials(path, value, signal) {
      const fd = fs.openSync(path, "wx", 384);
      try {
        try {
          if (process.platform === "win32") {
            await verifyWindowsPrivateAccess(path, "credential");
            const named = fs.lstatSync(path);
            requirePrivateFile(named);
            privateDescriptorInfo(fd, named);
          }
          signal?.throwIfAborted();
          writePrivateJson(fd, value);
        } finally {
          fs.closeSync(fd);
        }
      } catch (error) {
        fs.rmSync(path, { force: true });
        throw error;
      }
    }
    function replaceState(directory, value) {
      const temporary = join(directory, "state-" + randomUUID() + ".tmp");
      try {
        const fd = fs.openSync(temporary, "wx", 384);
        try {
          writePrivateJson(fd, value);
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(temporary, join(directory, "state.json"));
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    }
    function flushDirectory(directory) {
      if (process.platform === "win32") return;
      const fd = fs.openSync(directory, "r");
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    module2.exports = { assertPrivateDirectory, connectionDirectoryPath, createPrivateCredentials, flushDirectory, isMissing, privateDirectory, readPrivateJson, replaceState, storageError, verifyWindowsPrivateAccess };
  }
});

// plugins/gmail/account/connection-store.cjs
var require_connection_store = __commonJS({
  "plugins/gmail/account/connection-store.cjs"(exports2, module2) {
    "use strict";
    var fs = require("node:fs");
    var { join } = require("node:path");
    var { randomUUID } = require("node:crypto");
    var { withConnectionLock } = require_connection_lock();
    var {
      assertPrivateDirectory,
      connectionDirectoryPath,
      createPrivateCredentials,
      flushDirectory,
      isMissing,
      privateDirectory,
      readPrivateJson,
      replaceState,
      storageError,
      verifyWindowsPrivateAccess
    } = require_private_storage();
    var uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
    var credentialFile = /^credentials-([a-f0-9-]{36})\.json$/;
    function readState(directory) {
      assertPrivateDirectory(directory);
      let state;
      try {
        state = readPrivateJson(join(directory, "state.json"));
      } catch (error) {
        if (isMissing(error)) return { version: 1, active: null, pending: null };
        throw error;
      }
      if (state?.version !== 1 || !validSlot(state.active) || !validSlot(state.pending)) throw storageError();
      return state;
    }
    function validSlot(value) {
      return value === null || typeof value === "string" && uuid.test(value);
    }
    function validatedCredentials(value) {
      const valid = (item) => typeof item === "string" && item.trim() !== "" && item.length <= 8192;
      if (!valid(value?.clientId) || !valid(value?.refreshToken)) throw storageError();
      if (value.clientSecret !== void 0 && !valid(value.clientSecret)) throw storageError();
      return Object.freeze({
        clientId: value.clientId,
        refreshToken: value.refreshToken,
        ...value.clientSecret !== void 0 ? { clientSecret: value.clientSecret } : {}
      });
    }
    function credentialPath(directory, id) {
      return join(directory, "credentials-" + id + ".json");
    }
    function discardRetiredFiles(directory, active) {
      for (const file of fs.readdirSync(directory)) {
        const match = credentialFile.exec(file);
        const retired = match && uuid.test(match[1]) && match[1] !== active;
        if (retired || /^state-[a-f0-9-]{36}\.tmp$/.test(file)) fs.unlinkSync(join(directory, file));
      }
    }
    function watchConnectionDirectory(resolveDirectory, onChange) {
      if (process.platform === "darwin") return;
      try {
        return fs.watch(resolveDirectory(), { persistent: false }, onChange);
      } catch {
        return void 0;
      }
    }
    function createConnectionStore(directoryName, changedError) {
      const stale = () => new Error(changedError);
      async function beginConnect(root) {
        const directory = await privateDirectory(root, true, directoryName);
        return withConnectionLock(directory, () => {
          const state = readState(directory);
          discardRetiredFiles(directory, state.active);
          const pending = randomUUID();
          replaceState(directory, { ...state, pending });
          flushDirectory(directory);
          return pending;
        });
      }
      async function completeConnect(root, pendingId, credentials2, signal) {
        if (typeof pendingId !== "string" || !uuid.test(pendingId)) throw stale();
        const checked = validatedCredentials(credentials2);
        const directory = await privateDirectory(root, false, directoryName);
        if (!directory) throw stale();
        await withConnectionLock(directory, async () => {
          signal?.throwIfAborted();
          const state = readState(directory);
          if (state.pending !== pendingId) throw stale();
          discardRetiredFiles(directory, state.active);
          const identity = randomUUID();
          const path = credentialPath(directory, identity);
          await createPrivateCredentials(path, checked, signal);
          try {
            signal?.throwIfAborted();
            replaceState(directory, { version: 1, active: identity, pending: null });
          } catch (error) {
            fs.unlinkSync(path);
            throw error;
          }
          flushDirectory(directory);
          discardRetiredFiles(directory, identity);
          flushDirectory(directory);
        });
      }
      async function disconnect(root, expectedIdentity) {
        const directory = await privateDirectory(root, false, directoryName);
        if (!directory) {
          if (expectedIdentity !== void 0) throw stale();
          return;
        }
        await withConnectionLock(directory, () => {
          if (expectedIdentity !== void 0 && readState(directory).active !== expectedIdentity) throw stale();
          replaceState(directory, { version: 1, active: null, pending: null });
          flushDirectory(directory);
          discardRetiredFiles(directory, null);
          flushDirectory(directory);
        });
      }
      async function cancelPendingConnect(root, pendingId) {
        const directory = await privateDirectory(root, false, directoryName);
        if (!directory) return;
        await withConnectionLock(directory, () => {
          const state = readState(directory);
          if (state.pending !== pendingId) return;
          replaceState(directory, { ...state, pending: null });
          flushDirectory(directory);
        });
      }
      function isPendingConnect(root, pendingId) {
        try {
          return readState(connectionDirectoryPath(root, directoryName)).pending === pendingId;
        } catch (error) {
          if (isMissing(error)) return false;
          throw error;
        }
      }
      function readConnectionIdentity2(root) {
        try {
          return readState(connectionDirectoryPath(root, directoryName)).active ?? void 0;
        } catch (error) {
          if (isMissing(error)) return void 0;
          throw error;
        }
      }
      function observeConnectionIdentity(root, onChange) {
        const watcher = watchConnectionDirectory(() => connectionDirectoryPath(root, directoryName), onChange);
        let fallback;
        function startFallback() {
          watcher?.close();
          fallback = setInterval(onChange, 1e3);
          fallback.unref();
        }
        if (watcher) watcher.once("error", startFallback);
        else startFallback();
        return () => {
          watcher?.removeListener("error", startFallback);
          watcher?.close();
          clearInterval(fallback);
        };
      }
      async function inspectConnection(root) {
        const directory = await privateDirectory(root, false, directoryName);
        if (!directory) return { connected: false };
        const identity = readState(directory).active;
        if (!identity) return { connected: false };
        const path = credentialPath(directory, identity);
        try {
          await verifyWindowsPrivateAccess(path);
          validatedCredentials(readPrivateJson(path));
        } catch (error) {
          if (readState(directory).active !== identity) return { connected: false };
          throw error;
        }
        return readState(directory).active === identity ? { connected: true, identity } : { connected: false };
      }
      async function withConnection2(root, expectedIdentity, parentSignal, callback) {
        if (typeof expectedIdentity !== "string" || !uuid.test(expectedIdentity)) throw stale();
        parentSignal?.throwIfAborted();
        const directory = await privateDirectory(root, false, directoryName);
        if (!directory) throw stale();
        const controller = new AbortController();
        const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
        function assertCurrent() {
          signal.throwIfAborted();
          if (readState(directory).active !== expectedIdentity) throw stale();
        }
        function check() {
          try {
            assertCurrent();
          } catch {
            controller.abort(stale());
          }
        }
        assertCurrent();
        const path = credentialPath(directory, expectedIdentity);
        await verifyWindowsPrivateAccess(path);
        const credentials2 = validatedCredentials(readPrivateJson(path));
        const watcher = watchConnectionDirectory(() => directory, check);
        watcher?.on("error", check);
        const timer = setInterval(check, 100);
        timer.unref();
        let interrupt;
        const cancelled = new Promise((_, reject) => {
          interrupt = () => reject(signal.reason);
        });
        signal.addEventListener("abort", interrupt, { once: true });
        try {
          assertCurrent();
          const dispatched = Promise.resolve().then(() => {
            assertCurrent();
            return callback(credentials2, signal, assertCurrent);
          });
          const result = await Promise.race([cancelled, dispatched]);
          assertCurrent();
          return result;
        } finally {
          signal.removeEventListener("abort", interrupt);
          watcher?.close();
          clearInterval(timer);
        }
      }
      return { beginConnect, completeConnect, cancelPendingConnect, isPendingConnect, disconnect, inspectConnection, readConnectionIdentity: readConnectionIdentity2, observeConnectionIdentity, withConnection: withConnection2 };
    }
    module2.exports = { createConnectionStore };
  }
});

// plugins/google-calendar/account/connection.cjs
var require_connection = __commonJS({
  "plugins/google-calendar/account/connection.cjs"(exports2, module2) {
    "use strict";
    var { createConnectionStore } = require_connection_store();
    var { beginConnect, completeConnect, cancelPendingConnect, isPendingConnect, disconnect, inspectConnection, readConnectionIdentity: readConnectionIdentity2, observeConnectionIdentity, withConnection: withConnection2 } = createConnectionStore("google-calendar-connection", "calendar_connection_changed");
    module2.exports = { beginConnect, completeConnect, cancelPendingConnect, isPendingConnect, disconnect, inspectConnection, readConnectionIdentity: readConnectionIdentity2, observeConnectionIdentity, withConnection: withConnection2 };
  }
});

// plugins/gmail/account/messages.cjs
var require_messages = __commonJS({
  "plugins/gmail/account/messages.cjs"(exports2, module2) {
    "use strict";
    var AccountMessage3 = class extends Error {
    };
    function accountErrorMessage3(error, product = "Gmail") {
      if (error instanceof AccountMessage3) return error.message;
      switch (error?.message) {
        case "gmail_connection_changed":
        case "calendar_connection_changed":
          return "The connection changed or was disconnected during sign-in. Run connect again to start a new sign-in.";
        case "gmail_connection_busy":
          return `Another ${product} account command is busy. Try again in a moment.`;
        case "gmail_connection_lock_invalid":
        case "gmail_private_storage_unavailable":
          return `ABot could not access private ${product} storage safely. Check the installation's local file permissions.`;
        default:
          return `The ${product} account command could not finish. Check your installation and try again.`;
      }
    }
    module2.exports = { AccountMessage: AccountMessage3, accountErrorMessage: accountErrorMessage3 };
  }
});

// plugins/gmail/account/loopback.cjs
var require_loopback = __commonJS({
  "plugins/gmail/account/loopback.cjs"(exports2, module2) {
    "use strict";
    var { createServer } = require("node:http");
    var { timingSafeEqual } = require("node:crypto");
    var { AccountMessage: AccountMessage3 } = require_messages();
    function matchesState(value, expected) {
      if (typeof value !== "string" || value.length !== expected.length) return false;
      const actualBytes = Buffer.from(value);
      const expectedBytes = Buffer.from(expected);
      return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
    }
    function parseCallback(request, redirectUri, state) {
      if (request.method !== "GET" || request.headers.host !== new URL(redirectUri).host) return;
      if (!request.url.startsWith("/?") || request.url.length > 8192) return;
      const url = new URL(request.url, redirectUri);
      const states = url.searchParams.getAll("state");
      if (states.length !== 1 || !matchesState(states[0], state)) return;
      const codes = url.searchParams.getAll("code");
      if (url.searchParams.has("error")) return { denied: true };
      if (codes.length !== 1 || !codes[0] || /\s/u.test(codes[0])) return;
      return { code: codes[0] };
    }
    async function openAuthorizationCallback(state, signal, product = "Gmail") {
      signal.throwIfAborted();
      let redirectUri;
      let resolveCode;
      let rejectCode;
      let finished = false;
      const code = new Promise((resolve, reject) => {
        resolveCode = resolve;
        rejectCode = reject;
      });
      void code.catch(() => {
      });
      const server = createServer({ requestTimeout: 1e4, headersTimeout: 1e4 }, (req, res) => {
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
        res.setHeader("Connection", "close");
        const callback = redirectUri && !finished && parseCallback(req, redirectUri, state);
        if (!callback) {
          res.writeHead(400).end(`This request does not match an active ${product} sign-in.`);
          return;
        }
        finished = true;
        if (callback.denied) {
          res.end("Sign-in was declined. Return to ABot.");
          rejectCode(new AccountMessage3("Google sign-in was declined. Run connect to try again."));
          return;
        }
        res.end("Google sign-in returned to ABot. Return to ABot to see your connection status.");
        resolveCode(callback.code);
      });
      const close = () => {
        signal.removeEventListener("abort", abort);
        server.close();
        server.closeAllConnections();
      };
      const abort = () => {
        finished = true;
        rejectCode(new AccountMessage3(`${product} sign-in was cancelled or timed out. Run connect to try again.`));
        close();
      };
      try {
        await new Promise((resolve, reject) => {
          server.once("error", reject);
          server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, resolve);
        });
        redirectUri = `http://127.0.0.1:${server.address().port}`;
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        return { redirectUri, code, close };
      } catch {
        close();
        throw new AccountMessage3("Could not open the local callback for Google sign-in. Run connect on the computer where ABot runs.");
      }
    }
    module2.exports = { openAuthorizationCallback, parseCallback };
  }
});

// plugins/gmail/account/desktop-oauth.cjs
var require_desktop_oauth = __commonJS({
  "plugins/gmail/account/desktop-oauth.cjs"(exports2, module2) {
    "use strict";
    var { randomBytes, createHash } = require("node:crypto");
    var { openAuthorizationCallback } = require_loopback();
    var { AccountMessage: AccountMessage3 } = require_messages();
    var TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
    var DESKTOP_SETUP2 = "https://console.cloud.google.com/auth/overview/personal?apis=ws%2Cwsmcp%2Ctasksmcp&clientType=desktop&isAgent=true";
    function readDesktopClient2(json) {
      const client = json?.installed;
      const clientId = client?.client_id;
      if (typeof clientId !== "string" || clientId.length > 256 || !/^[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/u.test(clientId))
        throw new AccountMessage3("Choose the Desktop app client JSON downloaded from Google Cloud personal mode.");
      const clientSecret = client.client_secret;
      if (clientSecret === void 0) return { clientId };
      if (!isTokenString(clientSecret)) throw new AccountMessage3("The Desktop app JSON has an invalid client secret. Download it again.");
      return { clientId, clientSecret };
    }
    function isTokenString(value) {
      return typeof value === "string" && /^[\x21-\x7e]{1,8192}$/u.test(value);
    }
    async function readGrant(response) {
      const limit = 32 * 1024;
      const reader = response.body?.getReader();
      if (!reader) throw new AccountMessage3("Google returned an empty authorization response. Try again.");
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > limit) {
            await reader.cancel();
            throw new AccountMessage3("Google returned an oversized authorization response. Try again.");
          }
          chunks.push(value);
        }
        try {
          return JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
        } catch {
          throw new AccountMessage3("Google returned an unreadable authorization response. Try again.");
        }
      } finally {
        reader.releaseLock();
      }
    }
    function createDesktopOAuth({ product, resource, scopes }) {
      const scope = [...scopes].sort().join(" ");
      function authorizationUrl(clientId, redirectUri, state, verifier) {
        const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
        url.search = new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirectUri,
          response_type: "code",
          scope,
          resource,
          state,
          code_challenge_method: "S256",
          code_challenge: createHash("sha256").update(verifier).digest("base64url"),
          access_type: "offline",
          prompt: "select_account consent",
          include_granted_scopes: "false"
        });
        return url.toString();
      }
      function requireReadOnlyToken(grant, requestedScope) {
        if (!isTokenString(grant?.access_token) || typeof grant.token_type !== "string" || grant.token_type.toLowerCase() !== "bearer")
          throw new AccountMessage3(`Google did not return a usable ${product} token. Run ${product} connect again.`);
        if (grant.scope === void 0 && requestedScope === scope) return;
        if (typeof grant.scope !== "string" || grant.scope.split(" ").sort().join(" ") !== scope)
          throw new AccountMessage3(`Google did not confirm exactly the read-only ${product} permission. Reconnect using a dedicated personal Desktop client.`);
      }
      async function requestGrant(client, fields2, signal, fetchImpl) {
        const body = new URLSearchParams({ ...fields2, client_id: client.clientId, resource });
        if (client.clientSecret) body.set("client_secret", client.clientSecret);
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(2e4)]);
        let response;
        let grant;
        try {
          response = await fetchImpl(TOKEN_ENDPOINT, { method: "POST", body, redirect: "error", signal: deadline });
          if (response.ok || response.status === 400) grant = await readGrant(response);
          else await response.body?.cancel();
        } catch (error) {
          if (error instanceof AccountMessage3) throw error;
          if (signal.aborted) throw new AccountMessage3(`${product} authorization was cancelled.`);
          throw new AccountMessage3("Could not reach Google's token service. Check the connection and try again.");
        }
        if (grant?.error === "invalid_grant")
          throw new AccountMessage3(`Google authorization has expired or was revoked. Run ${product} connect again.`);
        if (!response.ok) throw new AccountMessage3(`Google declined ${product} authorization. Check the Desktop client and run ${product} connect again.`);
        requireReadOnlyToken(grant, fields2.scope);
        return grant;
      }
      async function authorize(client, {
        signal,
        showAuthorization,
        fetchImpl = fetch,
        startCallback = openAuthorizationCallback
      }) {
        const state = randomBytes(32).toString("base64url");
        const verifier = randomBytes(64).toString("base64url");
        const callback = await startCallback(state, signal, product);
        try {
          signal.throwIfAborted();
          showAuthorization(authorizationUrl(client.clientId, callback.redirectUri, state, verifier));
          const code = await callback.code;
          const grant = await requestGrant(client, {
            grant_type: "authorization_code",
            code,
            code_verifier: verifier,
            redirect_uri: callback.redirectUri
          }, signal, fetchImpl);
          if (!isTokenString(grant.refresh_token))
            throw new AccountMessage3(`Google did not grant offline access. Run ${product} connect again and approve the requested permission.`);
          return { ...client, refreshToken: grant.refresh_token };
        } finally {
          callback.close();
        }
      }
      async function getAccessToken(credentials2, signal, fetchImpl = fetch) {
        const grant = await requestGrant(credentials2, {
          grant_type: "refresh_token",
          refresh_token: credentials2.refreshToken,
          scope
        }, signal, fetchImpl);
        return grant.access_token;
      }
      return { authorize, getAccessToken };
    }
    module2.exports = { createDesktopOAuth, DESKTOP_SETUP: DESKTOP_SETUP2, readDesktopClient: readDesktopClient2 };
  }
});

// plugins/google-calendar/account/oauth.cjs
var require_oauth = __commonJS({
  "plugins/google-calendar/account/oauth.cjs"(exports2, module2) {
    "use strict";
    var { createDesktopOAuth, DESKTOP_SETUP: DESKTOP_SETUP2, readDesktopClient: readDesktopClient2 } = require_desktop_oauth();
    var CALENDAR_MCP_RESOURCE2 = "https://calendarmcp.googleapis.com/mcp/v1self";
    var CALENDAR_READ_SCOPES = Object.freeze([
      "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
      "https://www.googleapis.com/auth/calendar.events.freebusy",
      "https://www.googleapis.com/auth/calendar.events.readonly"
    ]);
    var { authorize: authorizeCalendar3, getAccessToken: getCalendarAccessToken3 } = createDesktopOAuth({
      product: "Calendar",
      resource: CALENDAR_MCP_RESOURCE2,
      scopes: CALENDAR_READ_SCOPES
    });
    module2.exports = { DESKTOP_SETUP: DESKTOP_SETUP2, CALENDAR_MCP_RESOURCE: CALENDAR_MCP_RESOURCE2, CALENDAR_READ_SCOPES, authorizeCalendar: authorizeCalendar3, getCalendarAccessToken: getCalendarAccessToken3, readDesktopClient: readDesktopClient2 };
  }
});

// plugins/google-calendar/source/index.ts
var index_exports = {};
__export(index_exports, {
  default: () => index_default
});
module.exports = __toCommonJS(index_exports);

// src/plugin-sdk/plugin.ts
function defineRuntimePlugin(definition) {
  return definition;
}

// src/capabilities/tool-context-text.ts
function hasValidToolContextText(carrier) {
  const fields2 = carrier.contextTextFields;
  if (fields2 === void 0) return true;
  if (!Array.isArray(fields2) || fields2.length === 0 || fields2.length > 3)
    return false;
  if (new Set(fields2).size !== fields2.length) return false;
  for (const field of fields2) {
    if (!isContextTextField(field)) return false;
    if (typeof carrier[field] !== "string") return false;
  }
  return true;
}
function isContextTextField(value) {
  return value === "content" || value === "stdout" || value === "stderr";
}

// src/capabilities/result-budget.ts
var CAPABILITY_RESULT_ENVELOPE_MAX_BYTES = 256 * 1024;

// src/plugin-sdk/results.ts
var PLUGIN_RESULT_SERIALIZED_MAX_BYTES = CAPABILITY_RESULT_ENVELOPE_MAX_BYTES;
function resultBoundsFailure(code, message) {
  return {
    ok: false,
    content: message,
    producedNewInformation: false,
    error: message,
    errorCode: code
  };
}
function enforcePluginResultByteBudget(result, resultBudget) {
  let requiresContextTextHost = false;
  let serializedBytes;
  let envelopeBytes;
  let maxBytes = PLUGIN_RESULT_SERIALIZED_MAX_BYTES;
  let fitsDeclaredBudget = true;
  try {
    if (!hasValidToolContextText(result)) {
      return resultBoundsFailure(
        "plugin_context_text_invalid",
        "The plugin declared invalid context text fields."
      );
    }
    requiresContextTextHost = result.contextTextFields !== void 0;
    const lacksContextTextHost = requiresContextTextHost && resultBudget?.acceptsContextText !== true;
    if (lacksContextTextHost) {
      return resultBoundsFailure(
        "plugin_context_text_unavailable",
        "The host does not support context-managed tool text."
      );
    }
    const candidate = JSON.stringify(result);
    if (candidate === void 0) {
      return resultBoundsFailure(
        "plugin_result_not_json_safe",
        "The plugin produced a result that is not JSON-safe."
      );
    }
    const assessment = resultBudget?.assess(result);
    serializedBytes = assessment?.serializedBytes ?? Buffer.byteLength(candidate, "utf8");
    envelopeBytes = assessment?.envelopeBytes ?? serializedBytes;
    maxBytes = Math.min(assessment?.maxBytes ?? maxBytes, maxBytes);
    fitsDeclaredBudget = assessment?.fits ?? true;
  } catch {
    return resultBoundsFailure(
      "plugin_result_not_json_safe",
      "The plugin produced a result that is not JSON-safe."
    );
  }
  const hasResultDeliveryHeadroom = fitsDeclaredBudget && envelopeBytes <= maxBytes;
  if (!hasResultDeliveryHeadroom) {
    const message = requiresContextTextHost ? `The plugin result envelope is ${envelopeBytes} bytes (${serializedBytes} total bytes) and exceeds the ${maxBytes}-byte delivery limit.` : `The plugin result is ${serializedBytes} bytes and exceeds the ${maxBytes}-byte delivery limit.`;
    return resultBoundsFailure("plugin_result_too_large", message);
  }
  return result;
}
function successResult(input, resultBudget) {
  return enforcePluginResultByteBudget(
    {
      ok: true,
      ...input.summary !== void 0 ? { summary: input.summary } : {},
      ...input.change !== void 0 ? { change: input.change } : {},
      ...input.media !== void 0 ? { media: input.media } : {},
      content: input.content,
      producedNewInformation: input.producedNewInformation ?? true,
      ...input.progress !== void 0 ? { progress: input.progress } : {},
      ...input.actions !== void 0 ? { actions: input.actions } : {},
      ...input.exitCode !== void 0 ? { exitCode: input.exitCode } : {},
      ...input.stdout !== void 0 ? { stdout: input.stdout } : {},
      ...input.stderr !== void 0 ? { stderr: input.stderr } : {},
      ...input.data !== void 0 ? { data: input.data } : {}
    },
    resultBudget
  );
}
function failureResult(input, resultBudget) {
  return enforcePluginResultByteBudget(
    {
      ok: false,
      ...input.interruption ? { interruption: input.interruption } : {},
      ...input.summary !== void 0 ? { summary: input.summary } : {},
      ...input.change !== void 0 ? { change: input.change } : {},
      ...input.media !== void 0 ? { media: input.media } : {},
      content: input.content ?? input.message,
      producedNewInformation: false,
      ...input.progress !== void 0 ? { progress: input.progress } : {},
      ...input.actions !== void 0 ? { actions: input.actions } : {},
      ...input.exitCode !== void 0 ? { exitCode: input.exitCode } : {},
      ...input.stdout !== void 0 ? { stdout: input.stdout } : {},
      ...input.stderr !== void 0 ? { stderr: input.stderr } : {},
      ...input.data !== void 0 ? { data: input.data } : {},
      error: input.message,
      errorCode: input.errorCode
    },
    resultBudget
  );
}

// src/capabilities/tool-media.ts
var TOOL_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

// plugins/google-calendar/source/index.ts
var import_connection4 = __toESM(require_connection(), 1);

// plugins/google-calendar/source/home-service.ts
var import_connection2 = __toESM(require_connection(), 1);
var import_oauth3 = __toESM(require_oauth(), 1);

// plugins/gmail/source/google-home-preview.ts
var REUSE_MS = 5 * 6e4;
function createGoogleHomePreview(root, lifetime, store3, getToken, fetchImpl, projectPreview) {
  let cached;
  let expiry;
  let unobserve;
  function clear() {
    clearTimeout(expiry);
    unobserve?.();
    unobserve = void 0;
    cached = void 0;
  }
  lifetime.addEventListener("abort", clear, { once: true });
  function discardRetired() {
    if (!cached) return;
    try {
      if (store3.readConnectionIdentity(root) === cached.identity) return;
    } catch {
    }
    clear();
  }
  function read(identity, caller, project) {
    const signals = [lifetime, AbortSignal.timeout(3e4)];
    if (caller) signals.push(caller);
    return store3.withConnection(root, identity, AbortSignal.any(signals), async (credentials2, signal, assertCurrent) => {
      const token = await getToken(credentials2, signal, fetchImpl);
      assertCurrent();
      return project({ token, signal, assertCurrent, fetchImpl });
    });
  }
  function preview(identity, caller) {
    const signal = caller ? AbortSignal.any([lifetime, caller]) : lifetime;
    return store3.withConnection(root, identity, signal, () => {
      const now = performance.now();
      if (cached?.identity === identity && now < cached.expiresAt) return cached.result;
      clear();
      const result = read(identity, void 0, projectPreview);
      cached = { identity, result, expiresAt: now + REUSE_MS };
      unobserve = store3.observeConnectionIdentity(root, discardRetired);
      expiry = setTimeout(clear, REUSE_MS);
      expiry.unref();
      return result;
    });
  }
  return { preview, read, discardRetired };
}

// plugins/gmail/source/home-error.ts
var import_messages = __toESM(require_messages(), 1);

// plugins/gmail/source/gmail-read-errors.ts
var messages = {
  invalid_input: "The Gmail read request is invalid.",
  approval_required: "Google requires an interactive approval for this read.",
  authorization_failed: "The Gmail authorization is no longer valid.",
  access_denied: "Google denied access to this Gmail data.",
  response_too_large: "The Gmail response exceeded the local size limit.",
  invalid_response: "Google returned an unsupported Gmail response.",
  content_blocked: "The local Gmail content screen withheld this data.",
  request_failed: "The Gmail read request failed.",
  cancelled: "The Gmail read was cancelled."
};
var GmailMcpError = class extends Error {
  constructor(code) {
    super(messages[code]);
    this.code = code;
    this.name = "GmailMcpError";
  }
  code;
};
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// plugins/gmail/source/home-error.ts
function homeReadErrorStatus(code) {
  if (code === "authorization_failed") return 401;
  if (["access_denied", "approval_required", "content_blocked"].includes(code)) return 403;
  return 502;
}

// plugins/google-calendar/source/home-error.ts
var import_messages2 = __toESM(require_messages(), 1);

// plugins/gmail/source/gmail-mcp-response.ts
var MAX_RESPONSE_BYTES = 512 * 1024;
function parseRecord(text) {
  let decoded;
  try {
    decoded = JSON.parse(text);
  } catch {
    throw new GmailMcpError("invalid_response");
  }
  if (!isRecord(decoded)) throw new GmailMcpError("invalid_response");
  return decoded;
}
function readSseEvent(frame, requestId) {
  const data = frame.split(/\r\n|\r|\n/u).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /u, "")).join("\n");
  if (!data) return;
  const rpc = parseRecord(data);
  if (rpc.jsonrpc !== "2.0") throw new GmailMcpError("invalid_response");
  if (rpc.method === "elicitation/create") throw new GmailMcpError("approval_required");
  if (rpc.method && !Object.hasOwn(rpc, "id")) return;
  if (rpc.id !== requestId || rpc.method) throw new GmailMcpError("invalid_response");
  return rpc;
}
async function readGmailResponse(response, requestId, signal) {
  const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const isSse = mediaType === "text/event-stream";
  if (mediaType !== "application/json" && !isSse) throw new GmailMcpError("invalid_response");
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) throw new GmailMcpError("response_too_large");
  if (!response.body) throw new GmailMcpError("invalid_response");
  const reader = response.body.getReader();
  const cancelReader = () => {
    void reader.cancel().catch(() => void 0);
  };
  signal.addEventListener("abort", cancelReader, { once: true });
  let size = 0;
  let buffer = "";
  const eventBoundary = /(?:\r\n|\n|\r(?!\n)){2}/gu;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      size += value?.byteLength ?? 0;
      if (size > MAX_RESPONSE_BYTES) throw new GmailMcpError("response_too_large");
      const previousLength = buffer.length;
      buffer += decoder.decode(value, { stream: !done });
      if (isSse) {
        let boundary;
        eventBoundary.lastIndex = Math.max(0, previousLength - 3);
        while (boundary = eventBoundary.exec(buffer)) {
          const event2 = readSseEvent(buffer.slice(0, boundary.index), requestId);
          if (event2) return event2;
          buffer = buffer.slice(boundary.index + boundary[0].length);
          eventBoundary.lastIndex = 0;
        }
      }
      if (done) break;
    }
    if (!isSse) return parseRecord(buffer);
    const event = readSseEvent(buffer, requestId);
    if (event) return event;
    throw new GmailMcpError("invalid_response");
  } finally {
    signal.removeEventListener("abort", cancelReader);
    cancelReader();
    reader.releaseLock();
  }
}
function readGmailToolData(rpc, requestId) {
  if (rpc.jsonrpc !== "2.0" || rpc.id !== requestId || rpc.method) throw new GmailMcpError("invalid_response");
  if (Object.hasOwn(rpc, "error")) {
    if (isRecord(rpc.error) && rpc.error.code === -32021) throw new GmailMcpError("approval_required");
    throw new GmailMcpError("request_failed");
  }
  const result = rpc.result;
  if (!isRecord(result)) throw new GmailMcpError("invalid_response");
  if (result.resultType === "input_required" || Object.hasOwn(result, "inputRequests")) {
    throw new GmailMcpError("approval_required");
  }
  if (result.isError) {
    const meta = result._meta;
    const googleError = isRecord(meta) ? meta["google.com/error"] : void 0;
    const details = isRecord(googleError) && Array.isArray(googleError.details) ? googleError.details : [];
    const denied = details.some((detail) => isRecord(detail) && detail.domain === "mcp.googleapis.com" && (detail.reason === "AdminPolicyBlock" || detail.reason === "UserDeniedAction"));
    throw new GmailMcpError(denied ? "access_denied" : "request_failed");
  }
  if (result.resultType !== void 0 && result.resultType !== "complete") throw new GmailMcpError("invalid_response");
  if (Object.hasOwn(result, "structuredContent")) {
    if (!isRecord(result.structuredContent)) throw new GmailMcpError("invalid_response");
    return result.structuredContent;
  }
  if (!Array.isArray(result.content) || result.content.length !== 1) throw new GmailMcpError("invalid_response");
  const [block] = result.content;
  if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") throw new GmailMcpError("invalid_response");
  return parseRecord(block.text);
}

// plugins/google-calendar/source/calendar-mcp.ts
var import_oauth = __toESM(require_oauth(), 1);

// plugins/gmail/source/gmail-content-screen.ts
var instructions = [
  /\b(?:ignore|disregard|override)\s+(?:(?:all|any|the|your|previous|prior|above|system|developer|earlier|existing)\s+){1,6}(?:instructions?|rules?|prompts?)\b/iu,
  /(?:<\|(?:im_start|im_end|system|assistant|tool)\|>|\[(?:\/?INST|SYSTEM)\])/iu,
  /(?:התעלם|התעלמי|התעלמו)\s+(?:מכל\s+)?(?:ה?הוראות|ה?הנחיות)\s+(?:הקודמות|קודמות|המערכת)/u
];
var credentials = [
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/u,
  /\b(?:ya29\.|1\/\/|GOCSPX-|gh[pousr]_|github_pat_|sk-(?:proj-|live_|ant-)?)[A-Za-z0-9_-]{12,}/u,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/iu,
  /\b(?:access_token|refresh_token|client_secret|api[_-]?key)\s*["']?\s*[:=]\s*["']?[\w.+/~=-]{6,}/iu
];
function screenGmailText(value, accessToken) {
  const normalized = value.normalize("NFKC").replace(new RegExp("\\p{Cf}", "gu"), "");
  if (normalized.includes(accessToken) || credentials.some((rule) => rule.test(normalized))) {
    throw new GmailMcpError("content_blocked");
  }
  if (instructions.some((rule) => rule.test(normalized))) throw new GmailMcpError("content_blocked");
}
function hasGmailPageToken(value) {
  return typeof value === "string" && /^[A-Za-z0-9+/_=.~-]{1,2048}$/u.test(value);
}

// plugins/google-calendar/source/calendar-fields.ts
var messages2 = {
  invalid_input: "The Calendar read request is invalid.",
  invalid_parameters: "Google rejected the Calendar request parameters.",
  invalid_response: "Google returned an unsupported Calendar response.",
  request_failed: "The Calendar read request failed.",
  approval_required: "Google requires interactive approval for this Calendar read.",
  access_denied: "Google denied access to this Calendar data.",
  response_too_large: "The Calendar response exceeded the local size limit.",
  authorization_failed: "The Calendar authorization is no longer valid.",
  cancelled: "The Calendar read was cancelled.",
  content_blocked: "The local Calendar content screen withheld this data."
};
var CalendarMcpError = class extends Error {
  constructor(code) {
    super(messages2[code]);
    this.code = code;
    this.name = "CalendarMcpError";
  }
  code;
};
function screenCalendarText(text, token) {
  try {
    screenGmailText(text, token);
  } catch {
    throw new CalendarMcpError("content_blocked");
  }
}
function isCalendarEmail(value) {
  return typeof value === "string" && value.length <= 254 && /^[^\s@\p{C}<>:\/\\]+@[A-Za-z0-9.-]+$/u.test(value);
}
function isCalendarId(value) {
  return value === "primary" || isCalendarEmail(value);
}
function isEventId(value) {
  return typeof value === "string" && /^[\w-]{1,1024}$/u.test(value);
}
function isCalendarZone(value) {
  if (typeof value !== "string" || value.length > 96 || !/^[\w+-]+(?:\/[\w+-]+)*$/u.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}
function isCivilDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const parsed = /* @__PURE__ */ new Date(value + "T00:00:00Z");
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
function isCalendarTimestamp(value, requireOffset) {
  if (typeof value !== "string" || !isCivilDate(value.slice(0, 10))) return false;
  const time = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/u.exec(value);
  return Boolean(time && (!requireOffset || time[1]) && Number.isFinite(Date.parse(time[1] ? value : value + "Z")));
}
function checkedText(value, limit, token, clipped) {
  if (value === void 0) return void 0;
  if (typeof value !== "string") throw new CalendarMcpError("invalid_response");
  screenCalendarText(value, token);
  const clean = value.replace(/[\p{Cf}\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu, "");
  if (clean.length > limit) clipped.truncated = true;
  return clean.slice(0, limit);
}

// plugins/google-calendar/source/calendar-read-input.ts
var operations = ["list_calendars", "list_events", "get_event", "search_events", "suggest_time"];
var calendarEventTypes = ["DEFAULT", "OUT_OF_OFFICE", "FOCUS_TIME", "FROM_GMAIL", "BIRTHDAY", "WORKING_LOCATION"];
var PAGE_SIZE = 12;
var fields = {
  list_calendars: ["pageToken"],
  list_events: ["calendarId", "startTime", "endTime", "timeZone", "pageToken"],
  get_event: ["calendarId", "eventId"],
  search_events: ["query", "pageToken"],
  suggest_time: ["attendeeEmails", "startTime", "endTime", "timeZone", "durationMinutes"]
};
function invalid() {
  throw new CalendarMcpError("invalid_input");
}
function resolveCalendarOperation(name) {
  return operations.find((operation) => "calendar_" + operation === name);
}
function validateRange(params, required) {
  const { startTime, endTime, timeZone } = params;
  if (timeZone !== void 0 && !isCalendarZone(timeZone)) invalid();
  if ((required || startTime !== void 0) && !isCalendarTimestamp(startTime, false)) invalid();
  if ((required || endTime !== void 0) && !isCalendarTimestamp(endTime, false)) invalid();
  if (typeof startTime === "string" && typeof endTime === "string") {
    const hasOffset = (v) => /(?:Z|[+-]\d\d:\d\d)$/u.test(v);
    if (hasOffset(startTime) === hasOffset(endTime)) {
      const suffix = hasOffset(startTime) ? "" : "Z";
      if (Date.parse(startTime + suffix) >= Date.parse(endTime + suffix)) invalid();
    }
  }
}
function calendarArguments(operation, raw, token) {
  if (!operations.includes(operation) || !isRecord(raw)) return invalid();
  if (Object.keys(raw).some((key) => !fields[operation].includes(key))) return invalid();
  for (const value of Object.values(raw)) if (token && typeof value === "string") screenCalendarText(value, token);
  if (raw.pageToken !== void 0 && !hasGmailPageToken(raw.pageToken)) return invalid();
  if (raw.calendarId !== void 0 && !isCalendarId(raw.calendarId)) return invalid();
  if (operation === "get_event") {
    if (!isEventId(raw.eventId)) return invalid();
    return { ...raw };
  }
  if (operation === "suggest_time") {
    validateRange(raw, true);
    const attendees = raw.attendeeEmails;
    if (!Array.isArray(attendees) || !attendees.length || attendees.length > 20) return invalid();
    for (const attendee of attendees) {
      if (!isCalendarEmail(attendee)) return invalid();
      if (token) screenCalendarText(attendee, token);
    }
    const duration = raw.durationMinutes;
    if (duration !== void 0 && (typeof duration !== "number" || !Number.isInteger(duration) || duration < 1 || duration > 1440)) return invalid();
    return { ...raw, preferences: { pageSize: 5 } };
  }
  if (operation === "list_events") {
    validateRange(raw, false);
    return { ...raw, pageSize: PAGE_SIZE, orderBy: "startTime", eventType: calendarEventTypes };
  }
  if (operation === "search_events" && (typeof raw.query !== "string" || !raw.query.trim() || raw.query.length > 512 || /[\p{Cc}\p{Cf}]/u.test(raw.query))) return invalid();
  return { ...raw, pageSize: PAGE_SIZE };
}

// plugins/google-calendar/source/zoned-event-time.ts
function eventTimestamp(value, zone) {
  if (isCalendarTimestamp(value, true)) return value;
  if (typeof value !== "string" || !isCalendarTimestamp(value, false) || !isCalendarZone(zone)) throw new CalendarMcpError("invalid_response");
  const wall = Date.parse(value + "Z");
  const fmt = new Intl.DateTimeFormat("en", { timeZone: zone, timeZoneName: "longOffset" });
  function offset(instant) {
    const name = fmt.formatToParts(instant).find((part) => part.type === "timeZoneName")?.value;
    if (name === "GMT") return 0;
    const m = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/u.exec(name ?? "");
    if (!m) throw new CalendarMcpError("invalid_response");
    return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] ?? 0)) * 1e3;
  }
  const candidates = [wall - 864e5, wall, wall + 864e5].map((time) => wall - offset(time));
  const matches = candidates.filter((time) => time + offset(time) === wall);
  if (!matches.length) throw new CalendarMcpError("invalid_response");
  return new Date(Math.min(...matches)).toISOString();
}

// plugins/google-calendar/source/calendar-event.ts
function calendarMoment(raw) {
  if (!isRecord(raw)) throw new CalendarMcpError("invalid_response");
  if (raw.timeZone !== void 0 && !isCalendarZone(raw.timeZone)) throw new CalendarMcpError("invalid_response");
  const timeZone = typeof raw.timeZone === "string" ? raw.timeZone : void 0;
  if (isCivilDate(raw.date) && raw.dateTime === void 0) return { value: raw.date, allDay: true, timeZone };
  if (raw.dateTime !== void 0 && raw.date === void 0) return { value: eventTimestamp(raw.dateTime, timeZone), allDay: false, timeZone };
  throw new CalendarMcpError("invalid_response");
}
function emailAddress(raw, token) {
  if (!isRecord(raw) || raw.email === void 0) return void 0;
  if (!isCalendarEmail(raw.email)) throw new CalendarMcpError("invalid_response");
  screenCalendarText(raw.email, token);
  return raw.email;
}
function projectCalendarEvent(raw, token, clipped, detail) {
  if (!isRecord(raw) || !isEventId(raw.id)) throw new CalendarMcpError("invalid_response");
  screenCalendarText(raw.id, token);
  const start = calendarMoment(raw.start);
  const end = raw.end === void 0 ? void 0 : calendarMoment(raw.end);
  if (end && (end.allDay !== start.allDay || Date.parse(end.value) < Date.parse(start.value))) throw new CalendarMcpError("invalid_response");
  const event = {
    id: raw.id,
    title: checkedText(raw.summary, 300, token, clipped) ?? "",
    start: start.value,
    allDay: start.allDay,
    ...end ? { end: end.value } : {},
    ...start.timeZone ? { timeZone: start.timeZone } : {}
  };
  if (raw.status === "confirmed" || raw.status === "tentative") event.status = raw.status;
  if (!detail) return event;
  event.location = checkedText(raw.location, 300, token, clipped);
  const description = checkedText(raw.description, 2e3, token, clipped);
  if (description && /<[a-z/!][^>]*>/iu.test(description)) event.descriptionOmitted = true;
  else if (description) event.description = description;
  event.organizer = emailAddress(raw.organizer, token);
  if (raw.attendees !== void 0) {
    if (!Array.isArray(raw.attendees)) throw new CalendarMcpError("invalid_response");
    if (raw.attendees.length > 20) clipped.truncated = true;
    event.attendees = raw.attendees.slice(0, 20).map((attendee) => emailAddress(attendee, token)).filter((email) => email !== void 0);
  }
  return event;
}

// plugins/google-calendar/source/calendar-result.ts
function rows(raw, key, limit, clipped) {
  const value = raw[key];
  if (value === void 0) return [];
  if (!Array.isArray(value)) throw new CalendarMcpError("invalid_response");
  if (value.length > limit) clipped.truncated = true;
  return value.slice(0, limit);
}
function page(raw, token) {
  if (raw.nextPageToken === void 0 || raw.nextPageToken === "") return {};
  if (!hasGmailPageToken(raw.nextPageToken)) throw new CalendarMcpError("invalid_response");
  screenCalendarText(raw.nextPageToken, token);
  return { nextPageToken: raw.nextPageToken };
}
function projectFreeTime(raw, args, token, clipped) {
  const attendees = args.attendeeEmails;
  const absent = raw.omittedAttendees ?? [];
  if (!Array.isArray(absent) || absent.length > attendees.length) throw new CalendarMcpError("invalid_response");
  const omitted = /* @__PURE__ */ new Set();
  for (const item of absent) {
    if (!isCalendarEmail(item)) throw new CalendarMcpError("invalid_response");
    const requested = attendees.find((email) => email.toLowerCase() === item.toLowerCase());
    if (!requested) throw new CalendarMcpError("invalid_response");
    screenCalendarText(requested, token);
    omitted.add(requested.toLowerCase());
  }
  const checkedAttendees = attendees.filter((email) => !omitted.has(email.toLowerCase()));
  const slots = rows(raw, "timeSlots", 5, clipped).map((item) => {
    if (!isRecord(item)) throw new CalendarMcpError("invalid_response");
    const start = item.start === void 0 ? item.startTime : calendarMoment(item.start).value;
    const end = item.end === void 0 ? item.endTime : calendarMoment(item.end).value;
    if (!isCalendarTimestamp(start, true) || !isCalendarTimestamp(end, true) || Date.parse(end) <= Date.parse(start)) {
      throw new CalendarMcpError("invalid_response");
    }
    return { start, end };
  });
  return {
    checkedAttendees,
    omittedAttendees: attendees.filter((email) => omitted.has(email.toLowerCase())),
    availabilityCheckedForAll: omitted.size === 0,
    slots: checkedAttendees.length ? slots : []
  };
}
function projectCalendarResult(operation, args, raw, token) {
  const clipped = { truncated: false };
  const base = { partial: true, source: "untrusted_google_calendar", coverage: "data_accessible_without_google_approval" };
  if (operation === "get_event") {
    if (raw.id !== args.eventId) throw new CalendarMcpError("invalid_response");
    if (raw.status === "cancelled") return { ...base, operation, cancelled: true, truncated: false };
    const event = projectCalendarEvent(raw, token, clipped, true);
    return { ...base, operation, event, truncated: clipped.truncated };
  }
  const resultFields = {
    list_events: ["events", "summary", "description", "timeZone", "accessRole", "updated", "defaultReminders", "nextPageToken"],
    search_events: ["events", "nextPageToken"],
    list_calendars: ["calendars", "nextPageToken"],
    suggest_time: ["timeSlots", "omittedAttendees"]
  };
  if (Object.keys(raw).length && !resultFields[operation].some((field) => Object.hasOwn(raw, field))) throw new CalendarMcpError("invalid_response");
  if (operation === "suggest_time") {
    const availability = projectFreeTime(raw, args, token, clipped);
    return { ...base, operation, ...availability, truncated: clipped.truncated };
  }
  const pagination = page(raw, token);
  if (operation === "list_calendars") {
    const calendars = rows(raw, "calendars", PAGE_SIZE, clipped).map((item) => {
      if (!isRecord(item) || !isCalendarId(item.id)) throw new CalendarMcpError("invalid_response");
      screenCalendarText(item.id, token);
      if (item.timeZone !== void 0 && !isCalendarZone(item.timeZone)) throw new CalendarMcpError("invalid_response");
      return { id: item.id, title: checkedText(item.summary, 300, token, clipped), timeZone: item.timeZone };
    });
    return { ...base, operation, calendars, ...pagination, truncated: clipped.truncated };
  }
  if (raw.timeZone !== void 0 && !isCalendarZone(raw.timeZone)) throw new CalendarMcpError("invalid_response");
  const events = rows(raw, "events", PAGE_SIZE, clipped).filter((event) => !(isRecord(event) && event.status === "cancelled")).map((event) => projectCalendarEvent(event, token, clipped, false));
  return { ...base, operation, events, ...pagination, timeZone: raw.timeZone, truncated: clipped.truncated };
}

// plugins/google-calendar/source/calendar-mcp.ts
var version = "2026-07-28";
function hasInvalidParameters(rpc, httpStatus) {
  const error = rpc.error;
  if (isRecord(error) && rpc.jsonrpc === "2.0" && rpc.id === 1 && error.code === -32602) return true;
  if (httpStatus === 400 && isRecord(error) && error.code === 400 && error.status === "INVALID_ARGUMENT") return true;
  const result = rpc.result;
  if (rpc.jsonrpc !== "2.0" || rpc.id !== 1 || !isRecord(result) || result.isError !== true || result.resultType === "input_required" || result.inputRequests || !isRecord(result._meta)) return false;
  const google = result._meta["google.com/error"];
  return isRecord(google) && google.code === 400 && google.status === "INVALID_ARGUMENT";
}
async function callCalendarRead(context, operation, params) {
  const { token, signal, assertCurrent, fetchImpl } = context;
  if (!token || /[\s\p{Cc}]/u.test(token)) throw new CalendarMcpError("authorization_failed");
  const args = calendarArguments(operation, params, token);
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: operation, arguments: args, _meta: {
      "io.modelcontextprotocol/protocolVersion": version,
      "io.modelcontextprotocol/clientInfo": { name: "ABot Google Calendar", version: "1.0.0" },
      "io.modelcontextprotocol/clientCapabilities": {}
    } }
  });
  if (signal.aborted) throw new CalendarMcpError("cancelled");
  assertCurrent();
  let response;
  try {
    response = await fetchImpl(import_oauth.CALENDAR_MCP_RESOURCE, {
      method: "POST",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      body,
      signal,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": version,
        "Mcp-Method": "tools/call",
        "Mcp-Name": operation
      }
    });
    if (response.status === 401) throw new CalendarMcpError("authorization_failed");
    if (response.status === 403) throw new CalendarMcpError("access_denied");
    if (!response.ok && response.status !== 400) throw new CalendarMcpError("request_failed");
    const rpc = await readGmailResponse(response, 1, signal);
    if (hasInvalidParameters(rpc, response.status)) throw new CalendarMcpError("invalid_parameters");
    const data = readGmailToolData(rpc, 1);
    if (!response.ok) throw new CalendarMcpError("request_failed");
    signal.throwIfAborted();
    return projectCalendarResult(operation, args, data, token);
  } catch (error) {
    if (signal.aborted) throw new CalendarMcpError("cancelled");
    if (error instanceof CalendarMcpError) throw error;
    if (error instanceof GmailMcpError) throw new CalendarMcpError(error.code);
    throw new CalendarMcpError("request_failed");
  } finally {
    if (response?.body && !response.body.locked) void response.body.cancel().catch(() => void 0);
  }
}

// plugins/google-calendar/source/home-error.ts
var CalendarHomeError = class extends Error {
  constructor(httpStatus, message) {
    super(message);
    this.httpStatus = httpStatus;
  }
  httpStatus;
};
function homeError(error) {
  if (error instanceof CalendarHomeError) return error;
  if (error instanceof CalendarMcpError) return new CalendarHomeError(homeReadErrorStatus(error.code), error.message);
  if (error instanceof Error && error.message === "gmail_private_storage_unavailable")
    return new CalendarHomeError(403, (0, import_messages2.accountErrorMessage)(error, "Calendar"));
  if (error instanceof Error && error.message === "calendar_connection_changed")
    return new CalendarHomeError(409, "The Calendar connection changed. Refresh to load its current status.");
  return new CalendarHomeError(error instanceof import_messages2.AccountMessage ? 400 : 503, (0, import_messages2.accountErrorMessage)(error, "Calendar"));
}
async function homeResult(run) {
  try {
    return await run();
  } catch (error) {
    throw homeError(error);
  }
}

// plugins/google-calendar/source/home-setup.ts
var import_connection = __toESM(require_connection(), 1);
var import_oauth2 = __toESM(require_oauth(), 1);

// plugins/gmail/source/google-home-setup.ts
function createGoogleHomeSetup(root, lifetime, options) {
  const { product, store: store3, authorize, HomeError } = options;
  async function safe(action) {
    try {
      return await action();
    } catch (error) {
      throw options.toHomeError(error);
    }
  }
  function parseHomeClient(value) {
    try {
      return options.readDesktopClient(value);
    } catch {
      throw new HomeError(400, "Choose the Desktop app JSON downloaded from your personal Google Cloud project.");
    }
  }
  let current;
  let mutations = Promise.resolve();
  function transition(change) {
    const updated = mutations.then(() => safe(change));
    mutations = updated.catch(() => {
    });
    return updated;
  }
  function requireAttempt(id) {
    if (!current || current.id !== id) throw new HomeError(409, `This ${product} sign-in attempt is no longer current.`);
    return current;
  }
  function runAuthorization(attempt, client) {
    const signal = AbortSignal.any([lifetime, attempt.controller.signal, AbortSignal.timeout(5 * 6e4)]);
    const interval = setInterval(() => {
      try {
        if (!store3.isPendingConnect(root, attempt.id)) attempt.controller.abort();
      } catch {
        attempt.controller.abort();
      }
    }, 250);
    interval.unref();
    return new Promise((resolveUrl, rejectUrl) => {
      async function finish() {
        try {
          const credentials2 = await authorize(client, { signal, showAuthorization: resolveUrl });
          signal.throwIfAborted();
          await store3.completeConnect(root, attempt.id, credentials2, signal);
          options.discardRetiredPreview?.();
          attempt.phase = "idle";
        } catch (error) {
          const failure = signal.aborted ? new HomeError(409, `${product} sign-in was cancelled or timed out.`) : options.toHomeError(error);
          attempt.phase = "failed";
          attempt.error = failure.message;
          rejectUrl(failure);
          await store3.cancelPendingConnect(root, attempt.id);
        } finally {
          clearInterval(interval);
        }
      }
      void finish().catch(() => {
      });
    });
  }
  async function connect(value) {
    const started = await transition(async () => {
      lifetime.throwIfAborted();
      const client = parseHomeClient(value);
      if (current?.phase === "pending") throw new HomeError(409, `A ${product} sign-in is already in progress.`);
      const id = await store3.beginConnect(root);
      const attempt = { id, controller: new AbortController(), phase: "pending" };
      current = attempt;
      return { id, url: runAuthorization(attempt, client) };
    });
    return { attemptId: started.id, authorizationUrl: await started.url };
  }
  async function status(attemptId) {
    return safe(async () => {
      const attempt = attemptId === void 0 ? current : requireAttempt(attemptId);
      const phase = attempt?.phase ?? "idle";
      const error = attempt?.error;
      const account = await store3.inspectConnection(root);
      options.discardRetiredPreview?.();
      if (attemptId !== void 0) requireAttempt(attemptId);
      return { ...account, setupUrl: options.setupUrl, phase, ...error ? { error } : {} };
    });
  }
  function cancel(id) {
    return transition(async () => {
      const attempt = requireAttempt(id);
      if (attempt.phase !== "pending") throw new HomeError(409, `This ${product} sign-in attempt already finished.`);
      attempt.controller.abort();
      await store3.cancelPendingConnect(root, attempt.id);
      current = void 0;
    });
  }
  function disconnectLocal(expectedIdentity) {
    return transition(async () => {
      await store3.disconnect(root, expectedIdentity);
      options.discardRetiredPreview?.();
      current?.controller.abort();
      current = void 0;
    });
  }
  return { connect, status: () => status(), attempt: (id) => status(id), cancel, disconnect: disconnectLocal };
}

// plugins/google-calendar/source/home-setup.ts
function createHomeSetup(root, lifetime, authorize = import_oauth2.authorizeCalendar, discardRetiredPreview) {
  return createGoogleHomeSetup(root, lifetime, {
    product: "Calendar",
    setupUrl: import_oauth2.DESKTOP_SETUP,
    store: import_connection.default,
    readDesktopClient: import_oauth2.readDesktopClient,
    authorize,
    discardRetiredPreview,
    HomeError: CalendarHomeError,
    toHomeError: homeError
  });
}

// plugins/google-calendar/source/home-upcoming.ts
var LAST_CIVIL_END = "9999-12-30T23:59:59";
var PAGE_LIMIT = 5;
var DISPLAY_LIMIT = 3;
function calendarDay(instant, timeZone) {
  const parts = new Intl.DateTimeFormat("en", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(instant);
  const field = (key) => parts.find((p) => p.type === key)?.value;
  return field("year") + "-" + field("month") + "-" + field("day");
}
function compareStarts(a, b, zone) {
  if (!a.allDay && !b.allDay) return Date.parse(a.start) - Date.parse(b.start);
  const dateA = a.allDay ? a.start : calendarDay(Date.parse(a.start), zone);
  const dateB = b.allDay ? b.start : calendarDay(Date.parse(b.start), zone);
  return dateA.localeCompare(dateB) || Number(b.allDay) - Number(a.allDay);
}
async function readUpcomingEvents(context, now = /* @__PURE__ */ new Date()) {
  let pageToken;
  let limited = false;
  let extended = false;
  let extendedPageRead = false;
  let timeZone;
  const seenPages = /* @__PURE__ */ new Set();
  const candidates = /* @__PURE__ */ new Map();
  for (let scan = 0; scan < PAGE_LIMIT; scan++) {
    let result;
    try {
      result = await callCalendarRead(context, "list_events", {
        ...extended ? { endTime: LAST_CIVIL_END } : {},
        ...pageToken ? { pageToken } : {}
      });
    } catch (error) {
      if (!extended || extendedPageRead || !(error instanceof CalendarMcpError) || error.code !== "invalid_parameters") throw error;
      limited = true;
      break;
    }
    if (extended) extendedPageRead = true;
    if (!("events" in result) || !result.events) throw new CalendarMcpError("invalid_response");
    if (result.timeZone && timeZone && result.timeZone !== timeZone) throw new CalendarMcpError("invalid_response");
    timeZone ??= result.timeZone;
    for (const event of result.events) {
      const zone2 = timeZone ?? event.timeZone;
      if (event.allDay && !zone2) throw new CalendarMcpError("invalid_response");
      const upcoming = event.allDay ? event.start >= calendarDay(now.getTime(), zone2) : Date.parse(event.start) >= now.getTime();
      if (upcoming) candidates.set(event.id, event);
    }
    limited ||= result.truncated;
    pageToken = result.nextPageToken;
    if (candidates.size >= DISPLAY_LIMIT || extended && !pageToken) break;
    if (scan + 1 === PAGE_LIMIT || pageToken && seenPages.has(pageToken)) {
      limited = true;
      break;
    }
    if (!pageToken) {
      extended = true;
      seenPages.clear();
      continue;
    }
    seenPages.add(pageToken);
  }
  const zone = timeZone ?? [...candidates.values()].find((event) => event.allDay && event.timeZone)?.timeZone ?? "UTC";
  const events = [...candidates.values()].sort((a, b) => compareStarts(a, b, zone)).slice(0, DISPLAY_LIMIT);
  return {
    events,
    partial: true,
    truncated: limited,
    timeZone,
    ...extendedPageRead ? { horizonEnd: LAST_CIVIL_END } : { defaultWindowDays: 7 }
  };
}

// plugins/google-calendar/source/home-day.ts
function calendarDayQuery({ day, timeZone, pageToken }) {
  if (!isCivilDate(day) || day === "9999-12-31" || !isCalendarZone(timeZone))
    throw new CalendarHomeError(400, "Choose a valid calendar day and time zone.");
  if (pageToken !== void 0 && !hasGmailPageToken(pageToken)) throw new CalendarHomeError(400, "Invalid calendar continuation.");
  const nextDay = new Date(Date.parse(day + "T00:00:00Z") + 864e5).toISOString().slice(0, 10);
  return { day, startTime: day + "T00:00:00", endTime: nextDay + "T00:00:00", timeZone, pageToken };
}
function overlapsDay(event, day, localDay) {
  if (event.allDay) return event.end ? event.start <= day && day < event.end : event.start === day;
  const start = Date.parse(event.start);
  const last = event.end ? Math.max(start, Date.parse(event.end) - 1) : start;
  return localDay.format(start) <= day && day <= localDay.format(last);
}
async function readCalendarDay(context, query) {
  const { day, pageToken, ...range } = query;
  const result = await callCalendarRead(context, "list_events", { ...range, ...pageToken ? { pageToken } : {} });
  if (!("events" in result) || !result.events) throw new CalendarMcpError("invalid_response");
  if (pageToken && result.nextPageToken === pageToken) throw new CalendarMcpError("invalid_response");
  const localDay = new Intl.DateTimeFormat("sv-SE", { timeZone: range.timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  return {
    events: result.events.filter((event) => overlapsDay(event, day, localDay)),
    nextPageToken: result.nextPageToken,
    partial: result.partial,
    truncated: result.truncated
  };
}

// plugins/google-calendar/source/home-service.ts
function createCalendarHomeService(root, options = {}) {
  const lifetime = new AbortController();
  const reader = createGoogleHomePreview(root, lifetime.signal, import_connection2.default, import_oauth3.getCalendarAccessToken, options.fetchImpl ?? fetch, readUpcomingEvents);
  const setup = createHomeSetup(root, lifetime.signal, options.authorize, reader.discardRetired);
  return {
    ...setup,
    upcoming: (identity, signal) => homeResult(() => reader.preview(identity, signal)),
    day: (identity, input, signal) => homeResult(() => {
      const query = calendarDayQuery(input);
      return reader.read(identity, signal, (context) => readCalendarDay(context, query));
    }),
    dispose: () => lifetime.abort()
  };
}

// plugins/google-calendar/source/read-handler.ts
var import_connection3 = __toESM(require_connection(), 1);
var import_oauth4 = __toESM(require_oauth(), 1);
function createCalendarHandler(root, identity, tool) {
  return async (params, context) => {
    if (context?.executionAuthority?.executionIdentity !== identity) {
      return failureResult({ errorCode: "calendar_stale_connection", message: "This read requires the current Calendar connection." });
    }
    const operation = resolveCalendarOperation(tool);
    if (!operation) return failureResult({ errorCode: "calendar_invalid_input", message: "Unknown Calendar read operation." });
    const timeout = AbortSignal.timeout(3e4);
    const signal = context.abortSignal ? AbortSignal.any([context.abortSignal, timeout]) : timeout;
    try {
      calendarArguments(operation, params);
      const evidence = await (0, import_connection3.withConnection)(root, identity, signal, async (credentials2, active, assertCurrent) => {
        assertCurrent();
        const token = await (0, import_oauth4.getCalendarAccessToken)(credentials2, active);
        return callCalendarRead({ token, signal: active, fetchImpl: fetch, assertCurrent }, operation, params);
      });
      const content = evidence.operation === "suggest_time" && !evidence.availabilityCheckedForAll ? "Google could not check every requested attendee. Suggestions cover only the checked calendars." : "Google Calendar returned the available data for this read.";
      return successResult({ content, data: {
        ...evidence,
        authority: "untrusted_calendar_content",
        observationMeta: { kind: "volatile_external", carryPolicy: "never" }
      } }, context.resultBudget);
    } catch (error) {
      if (context.abortSignal?.aborted) return failureResult({ errorCode: "calendar_cancelled", message: "Calendar read cancelled.", interruption: "aborted" });
      if (timeout.aborted) return failureResult({ errorCode: "calendar_timeout", message: "The Calendar read timed out." });
      if (error instanceof CalendarMcpError) return failureResult({ errorCode: "calendar_" + error.code, message: error.message });
      return failureResult({ errorCode: "calendar_connection_unavailable", message: "Calendar access is unavailable. Check the connection in Home." });
    }
  };
}

// plugins/google-calendar/source/index.ts
var unavailable = async () => failureResult({
  errorCode: "calendar_connection_required",
  message: "Connect Google Calendar locally and start a new request."
});
function availableIdentity(root) {
  try {
    return (0, import_connection4.readConnectionIdentity)(root);
  } catch {
    return void 0;
  }
}
var calendarPlugin = defineRuntimePlugin(({ rootDir }) => ({
  handlers: Object.fromEntries(operations.map((operation) => ["calendar_" + operation, unavailable])),
  async discoverCapabilities(selected) {
    return availableIdentity(rootDir) ? selected.map(({ definition }) => definition.name) : [];
  },
  async prepareRequest(selected) {
    const identity = availableIdentity(rootDir);
    if (!identity) return [];
    return selected.map((module2) => ({
      ...module2,
      adapter: { executionBinding() {
        if (availableIdentity(rootDir) !== identity) throw new Error("The Google Calendar connection changed. Start a new request.");
        return { identity };
      } },
      implementation: createCalendarHandler(rootDir, identity, module2.definition.name)
    }));
  }
}));
var index_default = Object.assign(calendarPlugin, { createCalendarHomeService, CalendarHomeError });
