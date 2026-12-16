// GENERATED FILE - DO NOT EDIT.
// Source: plugins/gmail/source/index.ts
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
    var { randomUUID: randomUUID2 } = require("node:crypto");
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
      const marker = process.pid + "-" + randomUUID2();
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
    var { randomUUID: randomUUID2 } = require("node:crypto");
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
      const temporary = join(directory, "state-" + randomUUID2() + ".tmp");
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

// plugins/gmail/account/read-approvals.cjs
var require_read_approvals = __commonJS({
  "plugins/gmail/account/read-approvals.cjs"(exports2, module2) {
    "use strict";
    var fs = require("node:fs");
    var { join } = require("node:path");
    var { randomUUID: randomUUID2 } = require("node:crypto");
    var { isDeepStrictEqual: isDeepStrictEqual4 } = require("node:util");
    var { withConnectionLock } = require_connection_lock();
    var { privateDirectory, readPrivateJson, createPrivateCredentials, verifyWindowsPrivateAccess, flushDirectory, isMissing } = require_private_storage();
    var uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
    var fileName = /^approval-(?:chat|home)-([a-f0-9-]{36})-([a-f0-9-]{36})(?:\.accepted-([A-Z][A-Z0-9_]{0,63}))?\.json$/u;
    var maxAge = 24 * 60 * 6e4;
    var maxPending = 64;
    var stale = () => new Error("gmail_approval_unavailable");
    function expired(path, now) {
      return now - fs.lstatSync(path).mtimeMs >= maxAge;
    }
    function discardRetiredApprovals(directory, identity) {
      const now = Date.now();
      const remaining = [];
      for (const name of fs.readdirSync(directory)) {
        const match = fileName.exec(name);
        if (!match) continue;
        const path = join(directory, name);
        if (identity !== match[1] || expired(path, now)) fs.unlinkSync(path);
        else remaining.push(name);
      }
      return remaining;
    }
    async function access(root, identity, callback) {
      if (typeof identity !== "string" || !uuid.test(identity)) throw stale();
      const dir = await privateDirectory(root, false, "gmail-connection");
      if (!dir) throw stale();
      return withConnectionLock(dir, async () => {
        const state = readPrivateJson(join(dir, "state.json"));
        if (state.version !== 1 || state.active !== identity) throw stale();
        return callback(dir, discardRetiredApprovals(dir, identity));
      });
    }
    async function saveReadApproval2(root, identity, record, signal) {
      if (record?.channel !== "home" && record?.channel !== "chat") throw stale();
      return access(root, identity, async (dir, remaining) => {
        signal?.throwIfAborted();
        if (record.channel === "home") {
          const previous = await readHomeTarget(dir, remaining, record.target);
          if (previous) {
            const prior = previous.record;
            if (record.operation !== prior.operation || !isDeepStrictEqual4(record.args, prior.args) || !isDeepStrictEqual4(record.prompt, prior.prompt)) throw stale();
            return previous.ref;
          }
        }
        if (remaining.length >= maxPending) throw new Error("gmail_approval_limit");
        const ref = randomUUID2();
        await createPrivateCredentials(join(dir, "approval-" + record.channel + "-" + identity + "-" + ref + ".json"), record, signal);
        flushDirectory(dir);
        return ref;
      });
    }
    async function readApprovalAt(path) {
      try {
        await verifyWindowsPrivateAccess(path);
        return readPrivateJson(path);
      } catch (err) {
        if (isMissing(err) || !fs.existsSync(path)) throw stale();
        throw err;
      }
    }
    function approvalName(identity, ref, channel, approvedChoice) {
      if (typeof ref !== "string" || !uuid.test(ref)) throw stale();
      if (typeof identity !== "string" || !uuid.test(identity)) throw stale();
      if (channel !== "home" && channel !== "chat") throw stale();
      const prefix = "approval-" + channel + "-" + identity + "-" + ref;
      if (approvedChoice === void 0) return prefix + ".json";
      if (channel !== "home" || typeof approvedChoice !== "string" || !/^[A-Z][A-Z0-9_]{0,63}$/u.test(approvedChoice)) throw stale();
      return prefix + ".accepted-" + approvedChoice + ".json";
    }
    async function useReadApproval3(root, identity, ref, channel, consume, check, approvedChoice) {
      const name = approvalName(identity, ref, channel, approvedChoice);
      if (!consume) {
        const dir = await privateDirectory(root, false, "gmail-connection");
        if (!dir || readPrivateJson(join(dir, "state.json")).active !== identity) throw stale();
        const path = join(dir, name);
        const record = await readApprovalAt(path);
        if (!check(record) || readPrivateJson(join(dir, "state.json")).active !== identity)
          throw stale();
        try {
          if (expired(path, Date.now())) throw stale();
        } catch (err) {
          if (isMissing(err)) throw stale();
          throw err;
        }
        return record;
      }
      return access(root, identity, async (dir) => {
        const path = join(dir, name);
        const record = await readApprovalAt(path);
        if (!check(record)) throw stale();
        fs.unlinkSync(path);
        flushDirectory(dir);
        return record;
      });
    }
    async function acceptHomeReadApproval2(root, identity, ref, choiceId, check) {
      if (choiceId === void 0) throw stale();
      const before = approvalName(identity, ref, "home");
      const after = approvalName(identity, ref, "home", choiceId);
      await access(root, identity, async (dir) => {
        const record = await readApprovalAt(join(dir, before));
        if (!check(record) || fs.existsSync(join(dir, after))) throw stale();
        fs.renameSync(join(dir, before), join(dir, after));
        flushDirectory(dir);
      });
    }
    async function readHomeTarget(dir, remaining, target) {
      for (const name of remaining) {
        if (!name.startsWith("approval-home-")) continue;
        const record = await readApprovalAt(join(dir, name));
        if (record.channel !== "home" || record.target !== target) continue;
        const [, , ref, approvedChoice] = fileName.exec(name);
        return { ref, record, ...approvedChoice && { approvedChoice } };
      }
    }
    function findHomeApproval2(root, identity, target) {
      return access(root, identity, (dir, remaining) => readHomeTarget(dir, remaining, target));
    }
    async function pruneReadApprovals(root) {
      const dir = await privateDirectory(root, false, "gmail-connection");
      if (!dir) return;
      await withConnectionLock(dir, () => discardRetiredApprovals(dir, readPrivateJson(join(dir, "state.json")).active));
    }
    module2.exports = { saveReadApproval: saveReadApproval2, useReadApproval: useReadApproval3, acceptHomeReadApproval: acceptHomeReadApproval2, findHomeApproval: findHomeApproval2, pruneReadApprovals };
  }
});

// plugins/gmail/account/connection-store.cjs
var require_connection_store = __commonJS({
  "plugins/gmail/account/connection-store.cjs"(exports2, module2) {
    "use strict";
    var fs = require("node:fs");
    var { join } = require("node:path");
    var { randomUUID: randomUUID2 } = require("node:crypto");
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
          const pending = randomUUID2();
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
          const identity = randomUUID2();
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

// plugins/gmail/account/connection.cjs
var require_connection = __commonJS({
  "plugins/gmail/account/connection.cjs"(exports2, module2) {
    "use strict";
    var { pruneReadApprovals } = require_read_approvals();
    var { createConnectionStore } = require_connection_store();
    var { beginConnect, completeConnect: publishConnection, cancelPendingConnect, isPendingConnect, disconnect: retireConnection, inspectConnection, readConnectionIdentity: readConnectionIdentity2, observeConnectionIdentity, withConnection: withConnection2 } = createConnectionStore("gmail-connection", "gmail_connection_changed");
    async function completeConnect(root, ...args) {
      await publishConnection(root, ...args);
      await pruneReadApprovals(root);
    }
    async function disconnect(root, ...args) {
      await retireConnection(root, ...args);
      await pruneReadApprovals(root);
    }
    module2.exports = { beginConnect, completeConnect, cancelPendingConnect, isPendingConnect, disconnect, inspectConnection, readConnectionIdentity: readConnectionIdentity2, observeConnectionIdentity, withConnection: withConnection2 };
  }
});

// plugins/gmail/account/messages.cjs
var require_messages = __commonJS({
  "plugins/gmail/account/messages.cjs"(exports2, module2) {
    "use strict";
    var AccountMessage2 = class extends Error {
    };
    function accountErrorMessage2(error, product = "Gmail") {
      if (error instanceof AccountMessage2) return error.message;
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
    module2.exports = { AccountMessage: AccountMessage2, accountErrorMessage: accountErrorMessage2 };
  }
});

// plugins/gmail/account/loopback.cjs
var require_loopback = __commonJS({
  "plugins/gmail/account/loopback.cjs"(exports2, module2) {
    "use strict";
    var { createServer } = require("node:http");
    var { timingSafeEqual: timingSafeEqual2 } = require("node:crypto");
    var { AccountMessage: AccountMessage2 } = require_messages();
    function matchesState(value, expected) {
      if (typeof value !== "string" || value.length !== expected.length) return false;
      const actualBytes = Buffer.from(value);
      const expectedBytes = Buffer.from(expected);
      return actualBytes.length === expectedBytes.length && timingSafeEqual2(actualBytes, expectedBytes);
    }
    function parseCallback(request2, redirectUri, state) {
      if (request2.method !== "GET" || request2.headers.host !== new URL(redirectUri).host) return;
      if (!request2.url.startsWith("/?") || request2.url.length > 8192) return;
      const url = new URL(request2.url, redirectUri);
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
          rejectCode(new AccountMessage2("Google sign-in was declined. Run connect to try again."));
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
        rejectCode(new AccountMessage2(`${product} sign-in was cancelled or timed out. Run connect to try again.`));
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
        throw new AccountMessage2("Could not open the local callback for Google sign-in. Run connect on the computer where ABot runs.");
      }
    }
    module2.exports = { openAuthorizationCallback, parseCallback };
  }
});

// plugins/gmail/account/desktop-oauth.cjs
var require_desktop_oauth = __commonJS({
  "plugins/gmail/account/desktop-oauth.cjs"(exports2, module2) {
    "use strict";
    var { randomBytes, createHash: createHash2 } = require("node:crypto");
    var { openAuthorizationCallback } = require_loopback();
    var { AccountMessage: AccountMessage2 } = require_messages();
    var TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
    var DESKTOP_SETUP2 = "https://console.cloud.google.com/auth/overview/personal?apis=ws%2Cwsmcp%2Ctasksmcp&clientType=desktop&isAgent=true";
    function readDesktopClient2(json) {
      const client = json?.installed;
      const clientId = client?.client_id;
      if (typeof clientId !== "string" || clientId.length > 256 || !/^[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/u.test(clientId))
        throw new AccountMessage2("Choose the Desktop app client JSON downloaded from Google Cloud personal mode.");
      const clientSecret = client.client_secret;
      if (clientSecret === void 0) return { clientId };
      if (!isTokenString(clientSecret)) throw new AccountMessage2("The Desktop app JSON has an invalid client secret. Download it again.");
      return { clientId, clientSecret };
    }
    function isTokenString(value) {
      return typeof value === "string" && /^[\x21-\x7e]{1,8192}$/u.test(value);
    }
    async function readGrant(response) {
      const limit = 32 * 1024;
      const reader = response.body?.getReader();
      if (!reader) throw new AccountMessage2("Google returned an empty authorization response. Try again.");
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > limit) {
            await reader.cancel();
            throw new AccountMessage2("Google returned an oversized authorization response. Try again.");
          }
          chunks.push(value);
        }
        try {
          return JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
        } catch {
          throw new AccountMessage2("Google returned an unreadable authorization response. Try again.");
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
          code_challenge: createHash2("sha256").update(verifier).digest("base64url"),
          access_type: "offline",
          prompt: "select_account consent",
          include_granted_scopes: "false"
        });
        return url.toString();
      }
      function requireReadOnlyToken(grant, requestedScope) {
        if (!isTokenString(grant?.access_token) || typeof grant.token_type !== "string" || grant.token_type.toLowerCase() !== "bearer")
          throw new AccountMessage2(`Google did not return a usable ${product} token. Run ${product} connect again.`);
        if (grant.scope === void 0 && requestedScope === scope) return;
        if (typeof grant.scope !== "string" || grant.scope.split(" ").sort().join(" ") !== scope)
          throw new AccountMessage2(`Google did not confirm exactly the read-only ${product} permission. Reconnect using a dedicated personal Desktop client.`);
      }
      async function requestGrant(client, fields, signal, fetchImpl) {
        const body = new URLSearchParams({ ...fields, client_id: client.clientId, resource });
        if (client.clientSecret) body.set("client_secret", client.clientSecret);
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(2e4)]);
        let response;
        let grant;
        try {
          response = await fetchImpl(TOKEN_ENDPOINT, { method: "POST", body, redirect: "error", signal: deadline });
          if (response.ok || response.status === 400) grant = await readGrant(response);
          else await response.body?.cancel();
        } catch (error) {
          if (error instanceof AccountMessage2) throw error;
          if (signal.aborted) throw new AccountMessage2(`${product} authorization was cancelled.`);
          throw new AccountMessage2("Could not reach Google's token service. Check the connection and try again.");
        }
        if (grant?.error === "invalid_grant")
          throw new AccountMessage2(`Google authorization has expired or was revoked. Run ${product} connect again.`);
        if (!response.ok) throw new AccountMessage2(`Google declined ${product} authorization. Check the Desktop client and run ${product} connect again.`);
        requireReadOnlyToken(grant, fields.scope);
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
            throw new AccountMessage2(`Google did not grant offline access. Run ${product} connect again and approve the requested permission.`);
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

// plugins/gmail/account/oauth.cjs
var require_oauth = __commonJS({
  "plugins/gmail/account/oauth.cjs"(exports2, module2) {
    "use strict";
    var { createDesktopOAuth, DESKTOP_SETUP: DESKTOP_SETUP2, readDesktopClient: readDesktopClient2 } = require_desktop_oauth();
    var GMAIL_READ_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
    var GMAIL_MCP_RESOURCE2 = "https://gmailmcp.googleapis.com/mcp/v1";
    var { authorize: authorizeGmail3, getAccessToken: getGmailAccessToken3 } = createDesktopOAuth({
      product: "Gmail",
      resource: GMAIL_MCP_RESOURCE2,
      scopes: [GMAIL_READ_SCOPE]
    });
    module2.exports = { DESKTOP_SETUP: DESKTOP_SETUP2, GMAIL_MCP_RESOURCE: GMAIL_MCP_RESOURCE2, GMAIL_READ_SCOPE, authorizeGmail: authorizeGmail3, getGmailAccessToken: getGmailAccessToken3, readDesktopClient: readDesktopClient2 };
  }
});

// plugins/gmail/source/index.ts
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
  const fields = carrier.contextTextFields;
  if (fields === void 0) return true;
  if (!Array.isArray(fields) || fields.length === 0 || fields.length > 3)
    return false;
  if (new Set(fields).size !== fields.length) return false;
  for (const field2 of fields) {
    if (!isContextTextField(field2)) return false;
    if (typeof carrier[field2] !== "string") return false;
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

// plugins/gmail/source/index.ts
var import_connection4 = __toESM(require_connection(), 1);
var import_node_crypto3 = require("node:crypto");

// plugins/gmail/source/read-approval.ts
var import_node_crypto = require("node:crypto");
var import_node_util = require("node:util");
var import_read_approvals = __toESM(require_read_approvals(), 1);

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
function hasGmailIdentifier(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
}
function hasGmailPageToken(value) {
  return typeof value === "string" && /^[A-Za-z0-9+/_=.~-]{1,2048}$/u.test(value);
}

// plugins/gmail/source/gmail-elicitation.ts
var allowChoices = {
  ALLOW_ONCE: "Allow this read once",
  ALLOW_OWNER_ALWAYS: "Always allow access to items from these owners",
  ALLOW_RESOURCE_ALWAYS: "Always allow access to these resources",
  ALLOW_AUDIENCE_ALWAYS: "Always allow for these recipients",
  ALLOW_TOOL_ALWAYS: "Always allow this Gmail tool"
};
function isGmailAllowChoice(value) {
  return typeof value === "string" && Object.hasOwn(allowChoices, value);
}
function scopeLabel(id, label) {
  if (!isGmailAllowChoice(id)) return;
  return allowChoices[id] + " — " + label;
}
var decisionErrors = {
  decision_not_displayable: "The full Google form does not fit in the approval card. Open Gmail to complete this read.",
  decision_limit: "There are too many pending Gmail reviews. Complete a pending review or try again after it expires.",
  decision_unavailable: "This Gmail approval has expired, changed or already been submitted. Start a new read.",
  decision_outcome_unknown: "The Gmail decision was submitted, but its outcome could not be confirmed. It will not be retried."
};
var GmailDecisionError = class extends Error {
  constructor(code) {
    super(decisionErrors[code]);
    this.code = code;
  }
  code;
};
var GmailInputRequired = class extends GmailMcpError {
  constructor(challenge) {
    super("approval_required");
    this.challenge = challenge;
  }
  challenge;
};
function printable(value, max, accessToken) {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\p{Cf}\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u.test(value)) return false;
  screenGmailText(value, accessToken);
  return true;
}
function parseGmailChallenge(result, accessToken, operation) {
  const invalid = () => new GmailMcpError("approval_required");
  if (result.resultType !== "input_required" || result.isError || Object.hasOwn(result, "structuredContent") || typeof result.requestState !== "string" || !result.requestState.length || result.requestState.length > 16384 || result.requestState.includes(accessToken) || !isRecord(result.inputRequests) || Object.keys(result.inputRequests).length !== 1) throw invalid();
  const request2 = result.inputRequests.approval_choice;
  if (!isRecord(request2) || request2.method !== "elicitation/create" || !isRecord(request2.params)) throw invalid();
  const { mode, message, requestedSchema } = request2.params;
  if (mode !== "form" || !printable(message, 4096, accessToken) || !isRecord(requestedSchema) || requestedSchema.type !== "object" || !Array.isArray(requestedSchema.required) || requestedSchema.required.length !== 1 || requestedSchema.required[0] !== "approval_choice" || !isRecord(requestedSchema.properties) || Object.keys(requestedSchema.properties).length !== 1) throw invalid();
  const field2 = requestedSchema.properties.approval_choice;
  if (!isRecord(field2) || field2.type !== "string" || !printable(field2.title, 256, accessToken) || !Array.isArray(field2.enum) || !Array.isArray(field2.enumNames) || field2.enum.length !== field2.enumNames.length || field2.enum.length < 2 || field2.enum.length > 8) throw invalid();
  const labels = field2.enumNames;
  const options = field2.enum.map((id, index) => {
    const label = labels[index];
    if (id !== "DENY_ONCE" && !isGmailAllowChoice(id) || !printable(label, 160, accessToken)) throw invalid();
    return { id, label };
  });
  const ids = new Set(options.map((option) => option.id));
  if (ids.size !== options.length || !ids.has("ALLOW_ONCE") || !ids.has("DENY_ONCE")) throw invalid();
  const title = "Gmail · " + operation + " — " + field2.title;
  const disclosed = [title, message, ...options.flatMap((option) => [option.id, option.label])];
  const requestState = result.requestState;
  if (disclosed.some((text) => text.includes(requestState))) throw invalid();
  return { requestState, prompt: { title, message, options } };
}

// plugins/gmail/source/read-approval.ts
var unavailable = () => new GmailDecisionError("decision_unavailable");
function storageFailure(error) {
  if (error instanceof Error && error.message === "gmail_approval_unavailable") throw unavailable();
  if (error instanceof Error && error.message === "gmail_approval_limit") throw new GmailDecisionError("decision_limit");
  throw error;
}
var refPattern = /^(chat|home):([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/u;
function isReviewRecord(value) {
  if (!isRecord(value) || !isRecord(value.prompt) || !isRecord(value.args)) return false;
  const { prompt } = value;
  return (value.channel === "home" || value.channel === "chat" && typeof value.owner === "string" && !!value.owner) && (value.operation === "search_threads" || value.operation === "get_thread") && typeof value.target === "string" && typeof value.round === "number" && Number.isInteger(value.round) && value.round >= 1 && value.round <= 3 && typeof value.requestState === "string" && !!value.requestState && typeof prompt.title === "string" && typeof prompt.message === "string" && Array.isArray(prompt.options) && prompt.options.every((option) => isRecord(option) && typeof option.id === "string" && typeof option.label === "string");
}
function reviewOptions(rawRef, record) {
  const { title: question, message: details, options } = record.prompt;
  if (question.length > 500 || details.length > 500) return [];
  return options.flatMap(({ id: option, label }) => {
    const scope = scopeLabel(option, label);
    return scope ? [{ reviewRef: record.channel + ":" + rawRef, option, scope, question, details }] : [];
  });
}
async function saveApproval(root, identity, record, signal) {
  if (!isReviewRecord(record)) throw unavailable();
  if (!reviewOptions("", record).length) throw new GmailDecisionError("decision_not_displayable");
  return (0, import_read_approvals.saveReadApproval)(root, identity, record, signal).catch(storageFailure);
}
async function loadReview(root, identity, owner, tool, params) {
  const ref = typeof params.reviewRef === "string" && refPattern.exec(params.reviewRef);
  if (!ref || params.action !== "review") throw unavailable();
  const channel = ref[1];
  const rawRef = ref[2];
  const accepts = (value) => isReviewRecord(value) && value.channel === channel && (channel === "home" || value.owner === owner) && tool === (value.operation === "search_threads" ? "gmail_search" : "gmail_read_thread");
  const record = await (0, import_read_approvals.useReadApproval)(root, identity, rawRef, channel, false, accepts).catch(storageFailure);
  if (!accepts(record)) throw unavailable();
  const options = reviewOptions(rawRef, record);
  if (!options.length) throw unavailable();
  const { action: _action, ...proposal } = params;
  const selection = options.find((option) => (0, import_node_util.isDeepStrictEqual)(option, proposal));
  if (!selection && Object.keys(proposal).length !== 1) throw unavailable();
  const binding = (0, import_node_crypto.createHash)("sha256").update(JSON.stringify([
    identity,
    owner,
    tool,
    params.reviewRef,
    record.requestState,
    selection ?? "inspect"
  ])).digest("hex");
  return { record, rawRef, options, selection, binding };
}
async function submitReview(root, identity, review) {
  if (!review.selection) throw unavailable();
  const matches = (value) => (0, import_node_util.isDeepStrictEqual)(value, review.record);
  if (review.record.channel === "home") {
    await (0, import_read_approvals.acceptHomeReadApproval)(root, identity, review.rawRef, review.selection.option, matches).catch(storageFailure);
  } else {
    await (0, import_read_approvals.useReadApproval)(root, identity, review.rawRef, "chat", true, matches).catch(storageFailure);
  }
}

// plugins/gmail/source/read-handler.ts
var import_node_util2 = require("node:util");
var import_connection = __toESM(require_connection(), 1);
var import_oauth2 = __toESM(require_oauth(), 1);

// plugins/gmail/source/gmail-mcp.ts
var import_oauth = __toESM(require_oauth(), 1);

// plugins/gmail/source/gmail-search-omissions.ts
var reasons = [
  "OMISSION_REASON_UNSPECIFIED",
  "SPAM",
  "CONFIDENTIAL",
  "ENCRYPTED",
  "SUSPICIOUS_SENDER",
  "SUSPICIOUS_CONTENT",
  "PROMPT_INJECTION_SUSPECTED",
  "DATA_PROTECTION_POLICY"
];
function projectGmailSearchOmissions(raw) {
  if (raw === void 0) return { providerReportedOmissions: false };
  if (!isRecord(raw)) throw new GmailMcpError("invalid_response");
  const entries = raw.omittedReasonCounts;
  if (entries === void 0) return { providerReportedOmissions: true };
  if (!Array.isArray(entries) || entries.length > 64) throw new GmailMcpError("invalid_response");
  if (!entries.length) return { providerReportedOmissions: true };
  const lowerBoundsByReason = {};
  let totalLowerBound = 0;
  for (const entry of entries) {
    if (!isRecord(entry)) throw new GmailMcpError("invalid_response");
    const count = entry.omittedCount;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > 2147483647) {
      throw new GmailMcpError("invalid_response");
    }
    const reason = reasons.find((known) => known === entry.reason) ?? "OTHER";
    lowerBoundsByReason[reason] = (lowerBoundsByReason[reason] ?? 0) + count;
    totalLowerBound += count;
  }
  return { providerReportedOmissions: true, pageOmissions: { totalLowerBound, lowerBoundsByReason } };
}
function collectHomeSearchOmissions(saved) {
  const totalsByQuery = new Map(saved?.totals);
  const confirmedReasons = new Set(saved?.reasons);
  return {
    addPage(query, raw) {
      const report = projectGmailSearchOmissions(raw);
      if (!report.providerReportedOmissions) return;
      const pageMinimum = Math.max(1, report.pageOmissions?.totalLowerBound ?? 0);
      totalsByQuery.set(query, (totalsByQuery.get(query) ?? 0) + pageMinimum);
      for (const reason of reasons) {
        if (reason !== "OMISSION_REASON_UNSPECIFIED" && (report.pageOmissions?.lowerBoundsByReason[reason] ?? 0) > 0)
          confirmedReasons.add(reason);
      }
    },
    snapshot() {
      return { totals: [...totalsByQuery], reasons: [...confirmedReasons] };
    },
    summary() {
      if (!totalsByQuery.size) return void 0;
      return { minimumCount: Math.max(...totalsByQuery.values()), reasons: [...confirmedReasons] };
    }
  };
}

// plugins/gmail/source/morning-search.ts
var clockKey = "gmail.morning-clock.v1";
var dateErrors = {
  invalid_morning_page: "Use the unchanged nextPageToken from the same morning search on this Gmail connection, or start a fresh search.",
  invalid_search_date: "Use search_morning_mail for this morning. For other dates use after:YYYY/MM/DD or before:YYYY/MM/DD. Use newer_than:1d only for a rolling day.",
  invalid_time_zone: "Use an IANA time zone such as Asia/Jerusalem, or omit it to use the Runtime computer's time zone."
};
var GmailSearchDateError = class extends Error {
  constructor(code) {
    super(dateErrors[code]);
    this.code = code;
  }
  code;
};
function validateSearchDates(query) {
  const operators = query.replace(/"(?:\\.|[^"\\])*(?:"|$)/gu, " ");
  if (/(?:^|[\s({])-?(?:after|before):(?:today|yesterday|tomorrow)(?=$|[\s)}])/iu.test(operators)) {
    throw new GmailSearchDateError("invalid_search_date");
  }
}
function isClock(value) {
  return isRecord(value) && typeof value.asOf === "number" && Number.isFinite(new Date(value.asOf).getTime()) && typeof value.timeZone === "string" && value.timeZone.length > 0 && value.timeZone.length <= 100;
}
function prepareMorningClock(state) {
  const saved = state?.read(clockKey);
  if (saved !== void 0 && !isClock(saved)) throw new GmailMcpError("invalid_input");
  const clock = saved ?? { asOf: Date.now(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  let registered = false;
  const useClock = () => {
    if (!registered) state?.register(clockKey, { snapshot: () => clock });
    registered = true;
    return clock;
  };
  if (saved !== void 0) useClock();
  return useClock;
}
function localFormatter(zone) {
  if (!zone || zone.length > 100 || /^[+-]/u.test(zone)) throw new GmailSearchDateError("invalid_time_zone");
  try {
    return new Intl.DateTimeFormat("sv-SE-u-ca-iso8601-nu-latn", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23"
    });
  } catch {
    throw new GmailSearchDateError("invalid_time_zone");
  }
}
function resolveMorning(params, clock) {
  if (params.unreadOnly !== void 0 && typeof params.unreadOnly !== "boolean") throw new GmailMcpError("invalid_input");
  const timeZone = params.timeZone === void 0 ? clock.timeZone : params.timeZone;
  if (typeof timeZone !== "string") throw new GmailSearchDateError("invalid_time_zone");
  localFormatter(timeZone);
  return { asOf: clock.asOf, timeZone, unreadOnly: params.unreadOnly === true };
}
function restoreMorning(value) {
  if (!isClock(value) || !("unreadOnly" in value) || typeof value.unreadOnly !== "boolean") throw new GmailMcpError("invalid_input");
  return resolveMorning({ unreadOnly: value.unreadOnly, timeZone: value.timeZone }, value);
}
function localDay(formatter, instant) {
  const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}
function morningDate(morning) {
  return localDay(localFormatter(morning.timeZone), morning.asOf).date;
}
function morningQuery(morning) {
  const day = Date.parse(morningDate(morning) + "T00:00:00Z");
  const dateAt = (offset) => new Date(day + offset * 864e5).toISOString().slice(0, 10).replaceAll("-", "/");
  return `${morning.unreadOnly ? "is:unread " : ""}after:${dateAt(-1)} before:${dateAt(2)}`;
}
function morningMessageFilter(morning) {
  const formatter = localFormatter(morning.timeZone);
  const { date } = localDay(formatter, morning.asOf);
  return (message) => {
    if (!isRecord(message)) throw new GmailMcpError("invalid_response");
    if (morning.unreadOnly && !(Array.isArray(message.labelIds) && message.labelIds.includes("UNREAD"))) return false;
    const time = typeof message.internalDate === "string" && /^\d{1,15}$/u.test(message.internalDate) ? Number(message.internalDate) : typeof message.date === "string" && /(?:Z|[+-]\d\d:\d\d)$/iu.test(message.date) ? Date.parse(message.date) : NaN;
    if (!Number.isFinite(time) || time > morning.asOf) return false;
    const local = localDay(formatter, time);
    return local.date === date && local.hour < 12;
  };
}

// plugins/gmail/source/gmail-mail-evidence.ts
var SEARCH_PAGE_SIZE = 8;
var MAX_THREAD_MESSAGES = 8;
var MAX_TEXT_PER_READ = 12e3;
function projectText(value, maxChars, state) {
  if (value === void 0) return void 0;
  if (typeof value !== "string") throw new GmailMcpError("invalid_response");
  screenGmailText(value, state.accessToken);
  const clean = value.replace(/[\p{Cf}\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu, "");
  const limit = Math.min(maxChars, state.remaining);
  const projected = clean.slice(0, limit);
  state.remaining -= projected.length;
  if (projected.length < clean.length) state.truncated = true;
  return projected;
}
function messageId(value, state) {
  if (!hasGmailIdentifier(value)) throw new GmailMcpError("invalid_response");
  screenGmailText(value, state.accessToken);
  return value;
}
function projectMessage(raw, includeBody, state) {
  if (!isRecord(raw)) throw new GmailMcpError("invalid_response");
  const projected = { id: messageId(raw.id, state) };
  const fields = { subject: 300, sender: 250, date: 48, snippet: 320, plaintextBody: 4e3 };
  for (const field2 of Object.keys(fields)) {
    if (field2 === "plaintextBody" && !includeBody) continue;
    const text = projectText(raw[field2], fields[field2], state);
    if (text !== void 0) projected[field2] = text;
  }
  return projected;
}
function projectThread(raw, includeBody, state, matchesMorning) {
  if (!isRecord(raw)) throw new GmailMcpError("invalid_response");
  const messages2 = raw.messages ?? [];
  if (!Array.isArray(messages2)) throw new GmailMcpError("invalid_response");
  const limit = matchesMorning ? 5 : includeBody ? MAX_THREAD_MESSAGES : 1;
  const page = messages2.slice(0, limit);
  const thread = {
    id: messageId(raw.id, state),
    messages: (matchesMorning ? page.filter(matchesMorning) : page).map((message) => projectMessage(message, includeBody, state))
  };
  if (messages2.length > limit) state.truncated = true;
  if (raw.messageCount === void 0) return thread;
  if (typeof raw.messageCount !== "number" || !Number.isSafeInteger(raw.messageCount) || raw.messageCount < 0) {
    throw new GmailMcpError("invalid_response");
  }
  if ((includeBody || matchesMorning) && raw.messageCount > page.length) state.truncated = true;
  if (matchesMorning) return thread;
  return { ...thread, messageCount: raw.messageCount };
}
function projectThreadRead(raw, requestedId, accessToken) {
  if (raw.id !== requestedId) throw new GmailMcpError("invalid_response");
  const state = { remaining: MAX_TEXT_PER_READ, truncated: false, accessToken };
  const thread = projectThread(raw, true, state);
  return {
    operation: "get_thread",
    source: "untrusted_gmail",
    partial: true,
    coverage: "accessible_messages_excluding_drafts",
    truncated: state.truncated,
    thread
  };
}
function projectThreadSearch(raw, accessToken, morning) {
  const state = { remaining: MAX_TEXT_PER_READ, truncated: false, accessToken };
  const searchFields = ["threads", "nextPageToken", "resultCountEstimate", "omittedContent"];
  if (Object.keys(raw).length && !searchFields.some((field2) => Object.hasOwn(raw, field2))) {
    throw new GmailMcpError("invalid_response");
  }
  const items = raw.threads ?? [];
  if (!Array.isArray(items)) throw new GmailMcpError("invalid_response");
  const matchesMorning = morning && morningMessageFilter(morning);
  const page = items.slice(0, SEARCH_PAGE_SIZE).map((item) => projectThread(item, false, state, matchesMorning));
  const threads = morning ? page.filter((thread) => thread.messages.length > 0) : page;
  const nextPageToken = raw.nextPageToken;
  if (nextPageToken !== void 0 && nextPageToken !== "") {
    if (!hasGmailPageToken(nextPageToken)) throw new GmailMcpError("invalid_response");
    screenGmailText(nextPageToken, accessToken);
  }
  return {
    operation: "search_threads",
    source: "untrusted_gmail",
    partial: true,
    coverage: "results_accessible_without_google_approval",
    truncated: state.truncated || items.length > SEARCH_PAGE_SIZE,
    hasMore: Boolean(nextPageToken),
    ...nextPageToken ? { nextPageToken } : {},
    ...projectGmailSearchOmissions(raw.omittedContent),
    ...morning ? { morning } : {},
    threads
  };
}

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

// plugins/gmail/source/gmail-mcp.ts
var PROTOCOL_VERSION = "2026-07-28";
function assertAccessToken(accessToken) {
  if (!accessToken || /[\s\p{Cc}]/u.test(accessToken)) throw new GmailMcpError("authorization_failed");
}
function gmailReadArguments(input, accessToken) {
  if (!isRecord(input)) throw new GmailMcpError("invalid_input");
  if (input.operation === "get_thread") {
    if (Object.keys(input).some((key) => !["operation", "threadId"].includes(key)) || !hasGmailIdentifier(input.threadId)) {
      throw new GmailMcpError("invalid_input");
    }
    if (accessToken) screenGmailText(input.threadId, accessToken);
    return { threadId: input.threadId, messageFormat: "PLAIN_TEXT" };
  }
  if (input.operation !== "search_threads") throw new GmailMcpError("invalid_input");
  if (Object.keys(input).some((key) => !["operation", "query", "pageToken", "morning"].includes(key))) throw new GmailMcpError("invalid_input");
  if (input.morning && input.query !== void 0) throw new GmailMcpError("invalid_input");
  const query = input.morning ? morningQuery(input.morning) : input.query;
  if (typeof query !== "string" || !query.trim() || query.length > 512 || /[\p{Cc}\p{Cf}]/u.test(query)) {
    throw new GmailMcpError("invalid_input");
  }
  validateSearchDates(query);
  if (accessToken) screenGmailText(query, accessToken);
  if (input.pageToken !== void 0) {
    if (!hasGmailPageToken(input.pageToken)) throw new GmailMcpError("invalid_input");
    if (accessToken) screenGmailText(input.pageToken, accessToken);
  }
  return {
    query,
    ...input.pageToken ? { pageToken: input.pageToken } : {},
    pageSize: SEARCH_PAGE_SIZE,
    view: input.morning ? "THREAD_VIEW_MINIMAL" : "THREAD_VIEW_SUMMARY"
  };
}
async function callGmailRead(input, accessToken, signal, fetchImpl = fetch, assertCurrent, decision) {
  assertAccessToken(accessToken);
  const args = gmailReadArguments(input, accessToken);
  const data = await requestGmailRead(input.operation, args, accessToken, signal, fetchImpl, assertCurrent, decision);
  if (input.operation === "get_thread" && args.threadId) return projectThreadRead(data, args.threadId, accessToken);
  return projectThreadSearch(data, accessToken, input.morning);
}
async function requestGmailRead(operation, args, accessToken, signal, fetchImpl, assertCurrent, decision) {
  assertAccessToken(accessToken);
  const requestId = (decision?.round ?? 0) + 1;
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: requestId,
    method: "tools/call",
    params: {
      name: operation,
      arguments: args,
      ...decision ? {
        requestState: decision.requestState,
        inputResponses: { approval_choice: decision.choiceId === null ? { action: "cancel" } : { action: "accept", content: { approval_choice: decision.choiceId } } }
      } : {},
      _meta: {
        "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientInfo": { name: "ABot Gmail", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } }
      }
    }
  });
  const timedSignal = AbortSignal.any([signal, AbortSignal.timeout(2e4)]);
  if (signal.aborted) throw new GmailMcpError("cancelled");
  assertCurrent?.();
  let response;
  let providerRejected = false;
  try {
    response = await fetchImpl(import_oauth.GMAIL_MCP_RESOURCE, {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      headers: {
        Authorization: "Bearer " + accessToken,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "tools/call",
        "Mcp-Name": operation
      },
      body,
      signal: timedSignal
    });
    if (response.status === 401) throw new GmailMcpError("authorization_failed");
    if (response.status === 403) throw new GmailMcpError("access_denied");
    if (!response.ok && response.status !== 400) throw new GmailMcpError("request_failed");
    const rpc = await readGmailResponse(response, requestId, timedSignal);
    const correlated = rpc.id === requestId && rpc.jsonrpc === "2.0" && !Object.hasOwn(rpc, "method");
    if (!correlated) throw new GmailMcpError("invalid_response");
    if (response.ok && !Object.hasOwn(rpc, "error") && isRecord(rpc.result) && rpc.result.resultType === "input_required") {
      throw new GmailInputRequired(parseGmailChallenge(rpc.result, accessToken, operation));
    }
    providerRejected = isRecord(rpc.error) && Number.isInteger(rpc.error.code) && !Object.hasOwn(rpc, "result") || isRecord(rpc.result) && rpc.result.isError === true && !Object.hasOwn(rpc, "error");
    if (decision && providerRejected && isRecord(rpc.error) && rpc.error.code === -32602)
      throw new GmailDecisionError("decision_unavailable");
    const data = readGmailToolData(rpc, requestId);
    if (!response.ok) throw new GmailMcpError("request_failed");
    if (signal.aborted) throw new GmailMcpError("cancelled");
    if (decision && (decision.choiceId === null || decision.choiceId === "DENY_ONCE")) throw new GmailMcpError("access_denied");
    return data;
  } catch (error) {
    if (decision && (decision.choiceId === null || decision.choiceId === "DENY_ONCE"))
      throw new GmailMcpError("access_denied");
    if (error instanceof GmailDecisionError) throw error;
    if (decision && !providerRejected && !(error instanceof GmailInputRequired) && !(error instanceof GmailMcpError && ["authorization_failed", "access_denied"].includes(error.code)))
      throw new GmailDecisionError("decision_outcome_unknown");
    if (signal.aborted) throw new GmailMcpError("cancelled");
    if (error instanceof GmailMcpError) throw error;
    throw new GmailMcpError("request_failed");
  } finally {
    if (response?.body && !response.body.locked) void response.body.cancel().catch(() => void 0);
  }
}

// plugins/gmail/source/morning-page.ts
var import_node_crypto2 = require("node:crypto");
function morningPages(identity, connectionSecret) {
  function sign(payload) {
    return (0, import_node_crypto2.createHmac)("sha256", connectionSecret).update("abot.gmail.morning-page.v1\0").update(identity).update("\0").update(payload).digest("base64url");
  }
  function encode(morning, pageToken) {
    const payload = Buffer.from(JSON.stringify({ morning, pageToken })).toString("base64url");
    return `gm1:${payload}.${sign(payload)}`;
  }
  function decode(cursor, controls) {
    const invalid = () => new GmailSearchDateError("invalid_morning_page");
    if (cursor.length > 3072) throw invalid();
    const match = /^gm1:([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/u.exec(cursor);
    if (!match) throw invalid();
    const [, payload, signature] = match;
    if (!(0, import_node_crypto2.timingSafeEqual)(Buffer.from(signature), Buffer.from(sign(payload)))) throw invalid();
    const value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!isRecord(value) || !hasGmailPageToken(value.pageToken)) throw invalid();
    const morning = restoreMorning(value.morning);
    if (controls.timeZone !== void 0 && controls.timeZone !== morning.timeZone) throw invalid();
    if (controls.unreadOnly !== void 0 && controls.unreadOnly !== morning.unreadOnly) throw invalid();
    return { morning, pageToken: value.pageToken };
  }
  return { encode, decode };
}

// plugins/gmail/source/read-handler.ts
function resolveReadInput(tool, params, paging) {
  const keys = Object.keys(params);
  if (tool === "gmail_read_thread" && typeof params.threadId === "string" && keys.length === 1) {
    return { operation: "get_thread", threadId: params.threadId };
  }
  if (tool !== "gmail_search") return;
  if (params.pageToken !== void 0 && typeof params.pageToken !== "string") return;
  if (params.action === "morning" && paging) {
    if (keys.some((key) => !["action", "unreadOnly", "timeZone", "pageToken"].includes(key))) return;
    if (params.pageToken !== void 0) return { operation: "search_threads", ...paging.pages.decode(params.pageToken, params) };
    return { operation: "search_threads", morning: resolveMorning(params, paging.clock()) };
  }
  if (typeof params.query !== "string" || keys.some((key) => key !== "query" && key !== "pageToken")) return;
  return {
    operation: "search_threads",
    query: params.query,
    ...typeof params.pageToken === "string" ? { pageToken: params.pageToken } : {}
  };
}
function originalRead(record) {
  const { query, threadId, pageToken } = record.args;
  const params = record.operation === "get_thread" ? { threadId } : { query, ...pageToken !== void 0 && { pageToken } };
  const input = record.progress === void 0 ? resolveReadInput(record.target, params) : { operation: "search_threads", morning: restoreMorning(record.progress), ...typeof pageToken === "string" ? { pageToken } : {} };
  if (!input || !(0, import_node_util2.isDeepStrictEqual)(gmailReadArguments(input), record.args)) throw new GmailDecisionError("decision_unavailable");
  return input;
}
function pendingReview(tool, options, budget) {
  return successResult({
    content: `Gmail is waiting for your approval. Use review_${tool}_access with one offered proposal to open the human approval card.`,
    data: { status: "approval_required", proposals: options }
  }, budget);
}
function searchSummary(page, continued) {
  let period = "";
  if (page.morning) {
    const when = continued ? `on the morning of ${morningDate(page.morning)}` : "this morning";
    period = ` ${when} in ${page.morning.timeZone}`;
  }
  const subject = page.morning?.unreadOnly ? "unread mail" : "matching mail";
  const count = page.threads.length;
  const found = count ? `found ${subject} in ${count} visible ${count === 1 ? "thread" : "threads"}` : `found no ${subject} on this page`;
  const scope = `The partial search of mail accessible to ABot${period} ${found}. Gmail can withhold other matches.`;
  return page.hasMore ? scope + " More pages are available." : scope;
}
function createGmailReadHandler(root, identity, tool, requestOwner, clock) {
  return async (params, context) => {
    const owner = context?.sharedState?.currentSessionId ?? requestOwner;
    const authority = context?.executionAuthority?.executionIdentity;
    const timeout = AbortSignal.timeout(3e4);
    const signal = context?.abortSignal ? AbortSignal.any([context.abortSignal, timeout]) : timeout;
    try {
      const review = params.action === "review" ? await loadReview(root, identity, owner, tool, params) : void 0;
      if (authority !== (review?.binding ?? identity))
        return failureResult({ errorCode: "gmail_stale_connection", message: "This call has no current Gmail approval." });
      if (review && !review.selection) return pendingReview(tool, review.options, context?.resultBudget);
      if (review?.record.channel === "home") {
        signal.throwIfAborted();
        await submitReview(root, identity, review);
        return successResult({ content: "You approved this Gmail Home read. Refresh Gmail Home to complete it." }, context?.resultBudget);
      }
      return await (0, import_connection.withConnection)(root, identity, signal, async (credentials2, active, assertCurrent) => {
        assertCurrent();
        const pages = morningPages(identity, credentials2.refreshToken);
        const input = review ? originalRead(review.record) : resolveReadInput(tool, params, { clock, pages });
        if (!input) throw new GmailMcpError("invalid_input");
        gmailReadArguments(input);
        const token = await (0, import_oauth2.getGmailAccessToken)(credentials2, active);
        assertCurrent();
        if (review) await submitReview(root, identity, review);
        const decision = review?.selection && {
          requestState: review.record.requestState,
          choiceId: review.selection.option,
          round: review.record.round
        };
        try {
          const evidence = await callGmailRead(input, token, active, fetch, assertCurrent, decision);
          return successResult({
            content: evidence.operation === "search_threads" ? searchSummary(evidence, Boolean(input.pageToken || review)) : "Gmail returned the available messages in this thread.",
            data: {
              authority: "untrusted_email_content",
              observationMeta: { kind: "volatile_external", carryPolicy: "never" },
              ...evidence,
              ...evidence.operation === "search_threads" && evidence.morning && evidence.nextPageToken ? { nextPageToken: pages.encode(evidence.morning, evidence.nextPageToken) } : {}
            }
          }, context?.resultBudget);
        } catch (error) {
          if (!(error instanceof GmailInputRequired)) throw error;
          const record = {
            ...error.challenge,
            channel: "chat",
            owner,
            target: tool,
            operation: input.operation,
            args: gmailReadArguments(input, token),
            round: (decision?.round ?? 0) + 1,
            ...input.morning ? { progress: input.morning } : {}
          };
          const ref = await saveApproval(root, identity, record, active);
          assertCurrent();
          return pendingReview(tool, reviewOptions(ref, record), context?.resultBudget);
        }
      });
    } catch (error) {
      if (error instanceof GmailDecisionError)
        return failureResult({ errorCode: "gmail_" + error.code, message: error.message });
      if (context?.abortSignal?.aborted)
        return failureResult({ errorCode: "gmail_cancelled", message: "Gmail read cancelled.", interruption: "aborted" });
      if (timeout.aborted) return failureResult({ errorCode: "gmail_timeout", message: "The Gmail read timed out." });
      if (error instanceof GmailMcpError || error instanceof GmailSearchDateError)
        return failureResult({ errorCode: "gmail_" + error.code, message: error.message });
      return failureResult({ errorCode: "gmail_connection_unavailable", message: "Gmail could not verify this connection or pending request. Start a fresh read." });
    }
  };
}

// plugins/gmail/source/home-service.ts
var import_connection3 = __toESM(require_connection(), 1);
var import_oauth4 = __toESM(require_oauth(), 1);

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
var GmailHomeError = class extends Error {
  constructor(httpStatus, message) {
    super(message);
    this.httpStatus = httpStatus;
  }
  httpStatus;
};
function homeReadErrorStatus(code) {
  if (code === "authorization_failed") return 401;
  if (["access_denied", "approval_required", "content_blocked"].includes(code)) return 403;
  return 502;
}
function homeError(error) {
  if (error instanceof GmailHomeError) return error;
  if (error instanceof GmailMcpError) return new GmailHomeError(homeReadErrorStatus(error.code), error.message);
  if (error instanceof Error && error.message === "gmail_private_storage_unavailable")
    return new GmailHomeError(403, (0, import_messages.accountErrorMessage)(error, "Gmail"));
  if (error instanceof Error && error.message === "gmail_connection_changed")
    return new GmailHomeError(409, "The Gmail connection changed. Refresh to load its current status.");
  return new GmailHomeError(error instanceof import_messages.AccountMessage ? 400 : 503, (0, import_messages.accountErrorMessage)(error));
}

// plugins/gmail/source/home-read-approval.ts
var import_node_util3 = require("node:util");
var import_read_approvals2 = __toESM(require_read_approvals(), 1);

// plugins/gmail/source/home-inbox.ts
var MAX_SEARCH_PAGES = 4;
var THREADS_PER_PAGE = 8;
var HOME_INBOX_LIMIT = 40;
function field(value, limit, token) {
  if (value === void 0) return void 0;
  if (typeof value !== "string") throw new GmailMcpError("invalid_response");
  screenGmailText(value, token);
  return value.replace(/[\p{Cf}\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu, "").slice(0, limit);
}
function messageHeader(threadId, raw, token) {
  if (!hasGmailIdentifier(raw.id) || raw.threadId !== void 0 && raw.threadId !== threadId)
    throw new GmailMcpError("invalid_response");
  screenGmailText(raw.id, token);
  screenGmailText(threadId, token);
  return {
    threadId,
    id: raw.id,
    unread: Array.isArray(raw.labelIds) && raw.labelIds.includes("UNREAD"),
    subject: field(raw.subject, 300, token),
    sender: field(raw.sender, 250, token),
    date: field(raw.date, 64, token)
  };
}
function inboxMessage(raw) {
  if (!isRecord(raw)) throw new GmailMcpError("invalid_response");
  return Array.isArray(raw.labelIds) && raw.labelIds.includes("INBOX");
}
function messageTime(raw, date) {
  if (typeof raw.internalDate === "string" && /^\d{1,15}$/u.test(raw.internalDate)) return Number(raw.internalDate);
  return Date.parse(date ?? "") || 0;
}
function request(context, operation, args, progress) {
  if (context.step) return context.step(operation, args, progress);
  return requestGmailRead(operation, args, context.token, context.signal, context.fetchImpl, context.assertCurrent);
}
async function threadMessages(context, threadId, messageFormat, progress) {
  const result = await request(context, "get_thread", { threadId, messageFormat }, progress);
  if (result.id !== threadId || !Array.isArray(result.messages)) throw new GmailMcpError("invalid_response");
  return result.messages;
}
function addHeaders(state, threadId, messages2, token) {
  const candidates = new Map(state.latest.map((entry) => [entry.header.id, entry]));
  for (const msg of messages2.filter(inboxMessage)) {
    const header = messageHeader(threadId, msg, token);
    candidates.set(header.id, { header, time: messageTime(msg, header.date) });
  }
  if (candidates.size > HOME_INBOX_LIMIT) state.truncated = true;
  state.latest = [...candidates.values()].sort((a, b) => b.time - a.time || state.seen.indexOf(a.header.threadId) - state.seen.indexOf(b.header.threadId)).slice(0, HOME_INBOX_LIMIT);
}
function takeSearchPage(context, state, data) {
  if (Object.keys(data).length && !["threads", "nextPageToken", "resultCountEstimate", "omittedContent"].some((key) => Object.hasOwn(data, key)))
    throw new GmailMcpError("invalid_response");
  const reports = collectHomeSearchOmissions(state.omissions);
  reports.addPage(state.query, data.omittedContent);
  state.omissions = reports.snapshot();
  const threads = data.threads ?? [];
  if (!Array.isArray(threads) || threads.length > THREADS_PER_PAGE) throw new GmailMcpError("invalid_response");
  for (const thread of threads) {
    if (!isRecord(thread) || !hasGmailIdentifier(thread.id)) throw new GmailMcpError("invalid_response");
    if (state.seen.includes(thread.id)) continue;
    state.seen.push(thread.id);
    screenGmailText(thread.id, context.token);
    const previews = thread.messages ?? [];
    if (!Array.isArray(previews)) throw new GmailMcpError("invalid_response");
    const complete = typeof thread.messageCount === "number" ? previews.length >= thread.messageCount : previews.length < 5;
    if (complete) addHeaders(state, thread.id, previews, context.token);
    else state.expand.push(thread.id);
  }
  if (data.nextPageToken && !hasGmailPageToken(data.nextPageToken)) throw new GmailMcpError("invalid_response");
  state.nextPageToken = data.nextPageToken;
}
function advancePage(context, state) {
  if (!state.nextPageToken || state.page >= MAX_SEARCH_PAGES) return false;
  const cutoff = state.latest[HOME_INBOX_LIMIT - 1]?.time;
  if (state.query === "in:inbox" && cutoff && cutoff > 864e5) {
    const from = new Date(cutoff - 864e5).toISOString().slice(0, 10).replaceAll("-", "/");
    state.truncated = true;
    state.query = "in:inbox after:" + from;
    state.pageToken = void 0;
    state.visited = [];
    return true;
  }
  if (state.visited.includes(state.nextPageToken)) throw new GmailMcpError("invalid_response");
  screenGmailText(state.nextPageToken, context.token);
  state.pageToken = state.nextPageToken;
  state.visited.push(state.pageToken);
  return true;
}
async function readHomeInbox(context, saved) {
  const state = saved ?? { query: "in:inbox", page: 0, visited: [], seen: [], expand: [], latest: [] };
  let continuingThread = state.expand.length > 0;
  do {
    if (!continuingThread) {
      const data = await request(context, "search_threads", {
        query: state.query,
        pageSize: THREADS_PER_PAGE,
        view: "THREAD_VIEW_MINIMAL",
        ...state.pageToken ? { pageToken: state.pageToken } : {}
      }, state);
      state.page++;
      takeSearchPage(context, state, data);
    }
    while (state.expand.length) {
      const id = state.expand[0];
      const messages2 = await threadMessages(context, id, "MINIMAL", state);
      addHeaders(state, id, messages2, context.token);
      state.expand.shift();
    }
    continuingThread = false;
  } while (advancePage(context, state));
  const omissions = collectHomeSearchOmissions(state.omissions).summary();
  return {
    messages: state.latest.map((entry) => entry.header),
    partial: true,
    ...state.truncated || state.nextPageToken ? { truncated: true } : {},
    ...omissions ? { omissions } : {}
  };
}
async function readHomeMessage(context, threadId, messageId2) {
  if (!hasGmailIdentifier(threadId) || !hasGmailIdentifier(messageId2)) throw new GmailMcpError("invalid_input");
  screenGmailText(threadId, context.token);
  screenGmailText(messageId2, context.token);
  const messages2 = await threadMessages(context, threadId, "PLAIN_TEXT");
  const selected = messages2.find((msg) => isRecord(msg) && msg.id === messageId2);
  if (!isRecord(selected) || !inboxMessage(selected)) throw new GmailHomeError(404, "This inbox message is no longer available.");
  const header = messageHeader(threadId, selected, context.token);
  const body = field(selected.plaintextBody ?? selected.snippet, 12e3, context.token);
  const truncated = typeof selected.plaintextBody === "string" ? selected.plaintextBody.length > 12e3 : Boolean(selected.snippet);
  return { ...header, body, truncated };
}

// plugins/gmail/source/home-read-approval.ts
async function findHomeReview(root, identity, target) {
  const saved = await (0, import_read_approvals2.findHomeApproval)(root, identity, target);
  if (!saved) return;
  if (!isReviewRecord(saved.record) || saved.record.channel !== "home" || saved.record.target !== target)
    throw new GmailDecisionError("decision_unavailable");
  if (saved.approvedChoice && !reviewOptions(saved.ref, saved.record).some((option) => option.option === saved.approvedChoice))
    throw new GmailDecisionError("decision_unavailable");
  return { ...saved, record: saved.record };
}
function presentHomeReview(ref, record) {
  const options = reviewOptions(ref, record);
  if (!options.length) throw new GmailMcpError("approval_required");
  return { approval: {
    reference: options[0].reviewRef,
    tool: record.operation === "get_thread" ? "gmail_read_thread" : "gmail_search",
    target: record.operation === "get_thread" ? record.args.threadId : record.args.query,
    scopes: options.map((option) => option.scope)
  } };
}
function restoreInboxProgress(raw) {
  if (!isRecord(raw) || typeof raw.query !== "string" || !/^in:inbox(?: after:\d{4}\/\d{2}\/\d{2})?$/u.test(raw.query) || !Number.isInteger(raw.page) || Number(raw.page) < 0 || Number(raw.page) > 4 || raw.pageToken !== void 0 && !hasGmailPageToken(raw.pageToken) || raw.nextPageToken !== void 0 && !hasGmailPageToken(raw.nextPageToken) || !Array.isArray(raw.visited) || raw.visited.length > 4 || !raw.visited.every(hasGmailPageToken) || !Array.isArray(raw.seen) || raw.seen.length > 32 || !raw.seen.every(hasGmailIdentifier) || !Array.isArray(raw.expand) || raw.expand.length > 8 || !raw.expand.every(hasGmailIdentifier) || !Array.isArray(raw.latest) || raw.latest.length > HOME_INBOX_LIMIT)
    throw new GmailDecisionError("decision_unavailable");
  return raw;
}
function fitInboxProgress(record, progress) {
  const saved = { ...progress, latest: [...progress.latest] };
  record.progress = saved;
  while (saved.latest.length && Buffer.byteLength(JSON.stringify(record)) > 32768) {
    saved.latest.pop();
    saved.truncated = true;
  }
}
var HomeReviewRequired = class extends Error {
  constructor(result) {
    super("gmail_home_review_required");
    this.result = result;
  }
  result;
};
async function runHomeRead(root, identity, target, context, saved) {
  let pending = saved;
  const step = async (operation, args, progress) => {
    const previous = pending;
    pending = void 0;
    let decision;
    if (previous) {
      const { approvedChoice, record } = previous;
      if (!approvedChoice || record.operation !== operation || !(0, import_node_util3.isDeepStrictEqual)(record.args, args))
        throw new GmailDecisionError("decision_unavailable");
      await (0, import_read_approvals2.useReadApproval)(root, identity, previous.ref, "home", true, (value) => (0, import_node_util3.isDeepStrictEqual)(value, record), approvedChoice);
      decision = { requestState: record.requestState, choiceId: approvedChoice, round: record.round };
    }
    try {
      return await requestGmailRead(operation, args, context.token, context.signal, context.fetchImpl, context.assertCurrent, decision);
    } catch (error) {
      if (!(error instanceof GmailInputRequired)) throw error;
      const record = {
        ...error.challenge,
        channel: "home",
        operation,
        args,
        target,
        progress,
        round: (previous?.record.round ?? 0) + 1
      };
      if (progress) fitInboxProgress(record, progress);
      const ref = await saveApproval(root, identity, record, context.signal);
      context.assertCurrent();
      throw new HomeReviewRequired(presentHomeReview(ref, record));
    }
  };
  try {
    if (target === "inbox")
      return await readHomeInbox({ ...context, step }, saved ? restoreInboxProgress(saved.record.progress) : void 0);
    const [kind, threadId, messageId2, extra] = target.split("/");
    if (kind !== "message" || extra !== void 0 || !hasGmailIdentifier(threadId) || !hasGmailIdentifier(messageId2))
      throw new GmailMcpError("invalid_input");
    return await readHomeMessage({ ...context, step }, threadId, messageId2);
  } catch (error) {
    if (error instanceof HomeReviewRequired) return error.result;
    throw error;
  }
}

// plugins/gmail/source/home-setup.ts
var import_connection2 = __toESM(require_connection(), 1);
var import_oauth3 = __toESM(require_oauth(), 1);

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

// plugins/gmail/source/home-setup.ts
function createHomeSetup(root, lifetime, authorize = import_oauth3.authorizeGmail, discardRetiredPreview) {
  return createGoogleHomeSetup(root, lifetime, {
    product: "Gmail",
    setupUrl: import_oauth3.DESKTOP_SETUP,
    store: import_connection2.default,
    readDesktopClient: import_oauth3.readDesktopClient,
    authorize,
    discardRetiredPreview,
    HomeError: GmailHomeError,
    toHomeError: homeError
  });
}

// plugins/gmail/source/home-service.ts
async function homeResult(run) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof GmailDecisionError) throw new GmailHomeError(error.code === "decision_unavailable" ? 409 : 502, error.message);
    if (error instanceof Error && error.message === "gmail_approval_unavailable")
      throw new GmailHomeError(409, "This Gmail request expired or has already been handled. Refresh Home to see the current request.");
    throw homeError(error);
  }
}
function createGmailHomeService(root, options = {}) {
  const lifetime = new AbortController();
  const fetchImpl = options.fetchImpl ?? fetch;
  function createReader(identity, saved) {
    const controller = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, controller.signal]);
    const reader = createGoogleHomePreview(root, signal, import_connection3.default, import_oauth4.getGmailAccessToken, fetchImpl, (context) => {
      const approved = saved;
      saved = void 0;
      return runHomeRead(root, identity, "inbox", context, approved);
    });
    return { ...reader, identity, ref: saved?.ref, controller };
  }
  let active;
  function readerFor(identity, approved) {
    if (active?.identity === identity && (!approved || active.ref === approved.ref)) return active;
    active?.controller.abort();
    active = createReader(identity, approved);
    return active;
  }
  function read(identity, target, signal) {
    const viewer = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
    return import_connection3.default.withConnection(root, identity, viewer, async (_grant, current, assertCurrent) => {
      const pending = await findHomeReview(root, identity, target);
      assertCurrent();
      if (pending && !pending.approvedChoice) return presentHomeReview(pending.ref, pending.record);
      if (target === "inbox") return readerFor(identity, pending).preview(identity, current);
      return readerFor(identity).read(identity, current, (context) => runHomeRead(root, identity, target, context, pending));
    });
  }
  const setup = createHomeSetup(root, lifetime.signal, options.authorize, () => active?.discardRetired());
  return {
    ...setup,
    inbox: (identity, signal) => homeResult(() => read(identity, "inbox", signal)),
    message: (identity, threadId, messageId2, signal) => homeResult(() => {
      if (!hasGmailIdentifier(threadId) || !hasGmailIdentifier(messageId2)) throw new GmailMcpError("invalid_input");
      return read(identity, "message/" + threadId + "/" + messageId2, signal);
    }),
    dispose: () => lifetime.abort()
  };
}

// plugins/gmail/source/index.ts
var unavailable2 = async () => failureResult({
  errorCode: "gmail_connection_required",
  message: "Connect Gmail locally and start a new request to read mail."
});
function availableIdentity(root) {
  try {
    return (0, import_connection4.readConnectionIdentity)(root);
  } catch {
    return void 0;
  }
}
var gmailPlugin = defineRuntimePlugin(({ rootDir }) => ({
  handlers: { gmail_search: unavailable2, gmail_read_thread: unavailable2 },
  async discoverCapabilities(selected) {
    if (!availableIdentity(rootDir)) return [];
    return selected.map(({ definition }) => definition.name);
  },
  async prepareRequest(selected, context) {
    const requestOwner = context?.requestId ?? (0, import_node_crypto3.randomUUID)();
    const identity = availableIdentity(rootDir);
    const clock = prepareMorningClock(context?.requestState);
    if (!identity) return [];
    return selected.map((module2) => ({
      ...module2,
      adapter: {
        async executionBinding(call, host) {
          if (availableIdentity(rootDir) !== identity)
            throw new Error("The Gmail account was disconnected or replaced. Start a new request.");
          if (call.params.action !== "review") return { identity };
          const review = await loadReview(rootDir, identity, host.sessionId ?? requestOwner, call.tool, call.params);
          if (!review.selection) return { identity: review.binding };
          const { scope, question, details } = review.selection;
          return {
            identity: review.binding,
            requiresApproval: true,
            metadata: { instruction: scope, displayTarget: question, inputPreview: details }
          };
        }
      },
      implementation: createGmailReadHandler(rootDir, identity, module2.definition.name, requestOwner, clock)
    }));
  }
}));
var index_default = Object.assign(gmailPlugin, { createGmailHomeService, GmailHomeError });
