"use strict";

const fs = require("node:fs");
const { join } = require("node:path");
const { randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { withConnectionLock } = require("./connection-lock.cjs");
const { privateDirectory, readPrivateJson, createPrivateCredentials, verifyWindowsPrivateAccess, flushDirectory, isMissing } = require("./private-storage.cjs");

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const fileName = /^approval-(?:chat|home)-([a-f0-9-]{36})-([a-f0-9-]{36})(?:\.accepted-([A-Z][A-Z0-9_]{0,63}))?\.json$/u;
const maxAge = 24 * 60 * 60_000;
const maxPending = 64;
const stale = () => new Error("gmail_approval_unavailable");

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

async function saveReadApproval(root, identity, record, signal) {
  if (record?.channel !== "home" && record?.channel !== "chat") throw stale();
  return access(root, identity, async (dir, remaining) => {
    signal?.throwIfAborted();
    if (record.channel === "home") {
      const previous = await readHomeTarget(dir, remaining, record.target);
      if (previous) {
        const prior = previous.record;
        if (record.operation !== prior.operation || !isDeepStrictEqual(record.args, prior.args) ||
            !isDeepStrictEqual(record.prompt, prior.prompt)) throw stale();
        return previous.ref;
      }
    }
    if (remaining.length >= maxPending) throw new Error("gmail_approval_limit");
    const ref = randomUUID();
    await createPrivateCredentials(join(dir, "approval-" + record.channel + "-" + identity + "-" + ref + ".json"), record, signal);
    flushDirectory(dir);
    return ref;
  });
}

async function readApprovalAt(path) {
  try {
    await verifyWindowsPrivateAccess(path);
    return readPrivateJson(path);
  } catch (err) { if (isMissing(err) || !fs.existsSync(path)) throw stale(); throw err; }
}

function approvalName(identity, ref, channel, approvedChoice) {
  if (typeof ref !== "string" || !uuid.test(ref)) throw stale();
  if (typeof identity !== "string" || !uuid.test(identity)) throw stale();
  if (channel !== "home" && channel !== "chat") throw stale();
  const prefix = "approval-" + channel + "-" + identity + "-" + ref;
  if (approvedChoice === undefined) return prefix + ".json";
  if (channel !== "home" || typeof approvedChoice !== "string" || !/^[A-Z][A-Z0-9_]{0,63}$/u.test(approvedChoice)) throw stale();
  return prefix + ".accepted-" + approvedChoice + ".json";
}

async function useReadApproval(root, identity, ref, channel, consume, check, approvedChoice) {
  const name = approvalName(identity, ref, channel, approvedChoice);
  if (!consume) {
    const dir = await privateDirectory(root, false, "gmail-connection");
    if (!dir || readPrivateJson(join(dir, "state.json")).active !== identity) throw stale();
    const path = join(dir, name);
    const record = await readApprovalAt(path);
    if (!check(record) || readPrivateJson(join(dir, "state.json")).active !== identity)
      throw stale();
    try { if (expired(path, Date.now())) throw stale(); }
    catch (err) { if (isMissing(err)) throw stale(); throw err; }
    return record;
  }
  return access(root, identity, async dir => {
    const path = join(dir, name);
    const record = await readApprovalAt(path);
    if (!check(record)) throw stale();
    // Remove and flush before the retry. Loss of its reply cannot cause a second dispatch.
    fs.unlinkSync(path);
    flushDirectory(dir);
    return record;
  });
}

async function acceptHomeReadApproval(root, identity, ref, choiceId, check) {
  if (choiceId === undefined) throw stale();
  const before = approvalName(identity, ref, "home");
  const after = approvalName(identity, ref, "home", choiceId);
  await access(root, identity, async dir => {
    const record = await readApprovalAt(join(dir, before));
    if (!check(record) || fs.existsSync(join(dir, after))) throw stale();
    // Keep the pending request's original expiry and owner-only file permissions.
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
    return { ref, record, ...(approvedChoice && { approvedChoice }) };
  }
}

function findHomeApproval(root, identity, target) {
  return access(root, identity, (dir, remaining) => readHomeTarget(dir, remaining, target));
}

async function pruneReadApprovals(root) {
  const dir = await privateDirectory(root, false, "gmail-connection");
  if (!dir) return;
  await withConnectionLock(dir, () => discardRetiredApprovals(dir, readPrivateJson(join(dir, "state.json")).active));
}

module.exports = { saveReadApproval, useReadApproval, acceptHomeReadApproval, findHomeApproval, pruneReadApprovals };
