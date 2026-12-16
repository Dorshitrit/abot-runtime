"use strict";

const fs = require("node:fs");
const { join } = require("node:path");
const { randomUUID } = require("node:crypto");
const { withConnectionLock } = require("./connection-lock.cjs");
const { assertPrivateDirectory, connectionDirectoryPath, createPrivateCredentials, flushDirectory, isMissing, privateDirectory, readPrivateJson,
  replaceState, storageError, verifyWindowsPrivateAccess } = require("./private-storage.cjs");

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const credentialFile = /^credentials-([a-f0-9-]{36})\.json$/;

function readState(directory) {
  assertPrivateDirectory(directory);
  let state;
  try { state = readPrivateJson(join(directory, "state.json")); }
  catch (error) {
    if (isMissing(error)) return { version: 1, active: null, pending: null };
    throw error;
  }
  if (state?.version !== 1 || !validSlot(state.active) || !validSlot(state.pending)) throw storageError();
  return state;
}

function validSlot(value) {
  return value === null || (typeof value === "string" && uuid.test(value));
}

function validatedCredentials(value) {
  const valid = item => typeof item === "string" && item.trim() !== "" && item.length <= 8192;
  if (!valid(value?.clientId) || !valid(value?.refreshToken)) throw storageError();
  if (value.clientSecret !== undefined && !valid(value.clientSecret)) throw storageError();
  return Object.freeze({ clientId: value.clientId, refreshToken: value.refreshToken,
    ...(value.clientSecret !== undefined ? { clientSecret: value.clientSecret } : {}) });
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
  // Closing an FSEvents watcher can block the macOS event loop. Use the existing identity polls there.
  if (process.platform === "darwin") return;
  try { return fs.watch(resolveDirectory(), { persistent: false }, onChange); }
  catch { return undefined; }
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

  async function completeConnect(root, pendingId, credentials, signal) {
    if (typeof pendingId !== "string" || !uuid.test(pendingId)) throw stale();
    const checked = validatedCredentials(credentials);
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
      } catch (error) { fs.unlinkSync(path); throw error; }
      flushDirectory(directory);
      discardRetiredFiles(directory, identity);
      flushDirectory(directory);
    });
  }

  async function disconnect(root, expectedIdentity) {
    const directory = await privateDirectory(root, false, directoryName);
    if (!directory) {
      if (expectedIdentity !== undefined) throw stale();
      return;
    }
    await withConnectionLock(directory, () => {
      if (expectedIdentity !== undefined && readState(directory).active !== expectedIdentity) throw stale();
      // One atomic change invalidates the active account and every pending OAuth flow.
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
    try { return readState(connectionDirectoryPath(root, directoryName)).pending === pendingId; }
    catch (error) { if (isMissing(error)) return false; throw error; }
  }

  // Catalog discovery only observes the marker. Credentials and native Windows
  // ACL checks stay on the account inspection and execution boundaries.
  function readConnectionIdentity(root) {
    try { return readState(connectionDirectoryPath(root, directoryName)).active ?? undefined; }
    catch (error) { if (isMissing(error)) return undefined; throw error; }
  }

  // Watch only while a Home preview is retained. If native notifications are
  // unavailable, check the local account marker until the consumer releases it.
  function observeConnectionIdentity(root, onChange) {
    const watcher = watchConnectionDirectory(() => connectionDirectoryPath(root, directoryName), onChange);
    let fallback;
    function startFallback() {
      watcher?.close();
      fallback = setInterval(onChange, 1000);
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

  async function withConnection(root, expectedIdentity, parentSignal, callback) {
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
      try { assertCurrent(); } catch { controller.abort(stale()); }
    }
    assertCurrent();
    const path = credentialPath(directory, expectedIdentity);
    await verifyWindowsPrivateAccess(path);
    const credentials = validatedCredentials(readPrivateJson(path));
    const watcher = watchConnectionDirectory(() => directory, check);
    watcher?.on("error", check);
    const timer = setInterval(check, 100);
    timer.unref();
    let interrupt;
    const cancelled = new Promise((_, reject) => { interrupt = () => reject(signal.reason); });
    signal.addEventListener("abort", interrupt, { once: true });
    try {
      assertCurrent();
      const dispatched = Promise.resolve().then(() => {
        assertCurrent();
        return callback(credentials, signal, assertCurrent);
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

  return { beginConnect, completeConnect, cancelPendingConnect, isPendingConnect, disconnect, inspectConnection, readConnectionIdentity, observeConnectionIdentity, withConnection };
}

module.exports = { createConnectionStore };
