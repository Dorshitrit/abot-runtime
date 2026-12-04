"use strict";

const fs = require("node:fs");
const { join } = require("node:path");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");

function removeEmptyDirectory(path) {
  try { fs.rmdirSync(path); }
  catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  }
}

// Only a marker with this unique incarnation can be removed. Another contender
// can publish a nonempty directory over an empty one, but never over a live owner.
function release(directory, marker) {
  try { fs.unlinkSync(join(directory, marker)); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  removeEmptyDirectory(directory);
}

function retireDeadOwner(directory) {
  let entries;
  try {
    if (!fs.lstatSync(directory).isDirectory()) throw new Error("gmail_connection_lock_invalid");
    entries = fs.readdirSync(directory);
  } catch (error) { if (error.code === "ENOENT") return; throw error; }
  if (!entries.length) return removeEmptyDirectory(directory);
  const match = /^(\d+)-[a-f0-9-]{36}$/.exec(entries[0]);
  if (entries.length !== 1 || !match) throw new Error("gmail_connection_lock_invalid");
  try { process.kill(Number(match[1]), 0); }
  catch (error) {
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
    fs.writeFileSync(join(candidate, marker), "", { flag: "wx", mode: 0o600 });
    const deadline = Date.now() + 10000;
    while (!claimed) {
      try { fs.renameSync(candidate, lock); claimed = true; }
      catch (error) {
        if (!["ENOTEMPTY", "EEXIST", "EPERM", "EACCES"].includes(error.code)) throw error;
        retireDeadOwner(lock);
        if (Date.now() >= deadline) throw new Error("gmail_connection_busy");
        await delay(10);
      }
    }
    return await action();
  } finally { release(claimed ? lock : candidate, marker); }
}

module.exports = { withConnectionLock };
