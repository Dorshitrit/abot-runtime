"use strict";

const fs = require("node:fs");
const { dirname, join } = require("node:path");
const { randomUUID } = require("node:crypto");
const { verifyWindowsPrivateAccess } = require("./windows-private-access.cjs");

const storageError = () => new Error("gmail_private_storage_unavailable");
const isMissing = error => error?.code === "ENOENT";

function ownerMatches(info) {
  return process.platform === "win32" || Number(info.uid) === process.getuid();
}

function requireDirectory(path, privateDirectory) {
  const info = fs.lstatSync(path);
  if (!info.isDirectory() || !ownerMatches(info)) throw storageError();
  if (process.platform !== "win32" && (info.mode & (privateDirectory ? 0o077 : 0o022))) throw storageError();
}

function installDirectory(path, mode) {
  try { fs.mkdirSync(path, { mode }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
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
  if (create) installDirectory(runtime, 0o700);
  try { requireDirectory(runtime, false); }
  catch (error) { if (!create && isMissing(error)) return undefined; throw error; }
  try { requireDirectory(directory, true); }
  catch (error) {
    if (!isMissing(error)) throw error;
    if (!create) return undefined;
    if (process.platform === "win32") {
      const candidate = fs.mkdtempSync(join(runtime, "." + directoryName + "-private-"));
      try {
        await verifyWindowsPrivateAccess(candidate, "directory");
        try { fs.renameSync(candidate, directory); }
        catch (conflict) {
          if (!["EEXIST", "EPERM", "EACCES", "ENOTEMPTY"].includes(conflict.code)) throw conflict;
        }
      } finally {
        try { fs.rmdirSync(candidate); } catch (failure) { if (!isMissing(failure)) throw failure; }
      }
    } else installDirectory(directory, 0o700);
    requireDirectory(directory, true);
  }
  await verifyWindowsPrivateAccess(directory);
  return directory;
}

function requirePrivateFile(info) {
  if (!info.isFile() || info.nlink !== 1 || !ownerMatches(info)) throw storageError();
  if (process.platform !== "win32" && (info.mode & 0o077)) throw storageError();
  if (info.size > 32768) throw storageError();
}

function privateDescriptorInfo(fd, named) {
  const opened = fs.fstatSync(fd);
  requirePrivateFile(opened);
  if (named.dev !== opened.dev || named.ino !== opened.ino) throw storageError();
  return opened;
}

// Read only a bounded, ordinary, privately owned file. The fstat checks bind its
// identity to the descriptor actually read even if a name is replaced concurrently.
function readPrivateJson(path) {
  const before = fs.lstatSync(path);
  requirePrivateFile(before);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const fd = fs.openSync(path, flags);
  try {
    const info = privateDescriptorInfo(fd, before);
    const buffer = Buffer.alloc(info.size);
    if (fs.readSync(fd, buffer, 0, buffer.length, 0) !== buffer.length) throw storageError();
    try { return JSON.parse(buffer.toString("utf8")); } catch { throw storageError(); }
    finally { buffer.fill(0); }
  } finally { fs.closeSync(fd); }
}

function writePrivateJson(fd, value) {
  const raw = JSON.stringify(value);
  if (Buffer.byteLength(raw) > 32768) throw storageError();
  fs.writeFileSync(fd, raw);
  fs.fsyncSync(fd);
}

async function createPrivateCredentials(path, value, signal) {
  const fd = fs.openSync(path, "wx", 0o600);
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
    } finally { fs.closeSync(fd); }
  } catch (error) {
    fs.rmSync(path, { force: true });
    throw error;
  }
}

function replaceState(directory, value) {
  const temporary = join(directory, "state-" + randomUUID() + ".tmp");
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    try { writePrivateJson(fd, value); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, join(directory, "state.json"));
  } finally { fs.rmSync(temporary, { force: true }); }
}

function flushDirectory(directory) {
  if (process.platform === "win32") return;
  const fd = fs.openSync(directory, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

module.exports = { assertPrivateDirectory, connectionDirectoryPath, createPrivateCredentials, flushDirectory, isMissing, privateDirectory, readPrivateJson, replaceState, storageError, verifyWindowsPrivateAccess };
