"use strict";

const { open, realpath, stat } = require("node:fs/promises");
const { constants } = require("node:fs");
const { homedir } = require("node:os");
const { join, resolve } = require("node:path");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline/promises");
const { DESKTOP_SETUP, readDesktopClient } = require("./oauth.cjs");
const { AccountMessage } = require("./messages.cjs");

function pathFromPrompt(input) {
  const path = input.trim().replace(/^(["'])(.*)\1$/u, "$2");
  const local = process.platform === "win32" ? path : path.replaceAll("\\ ", " ");
  return local.startsWith("~/") ? join(homedir(), local.slice(2)) : local;
}

async function chooseDesktopClient(clientFile) {
  let path = clientFile;
  if (!path) {
    console.log("1. Create a personal Desktop app client in Google Cloud using this setup page:");
    console.log(DESKTOP_SETUP);
    console.log("2. Keep “Use this client for an AI-powered agent” selected and download the client JSON.");
    if (!process.stdin.isTTY)
      throw new AccountMessage("Run connect --client <downloaded-json-file> after downloading the Desktop app client.");
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      path = pathFromPrompt(await prompt.question("3. Enter the path to the downloaded JSON file: "));
    } finally {
      prompt.close();
    }
  }
  if (!path) throw new AccountMessage("A path to your downloaded Desktop app JSON is required.");
  let file;
  let parsed;
  try {
    file = await open(resolve(path), constants.O_RDONLY | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || info.size > 65_536) throw new Error();
    const bytes = Buffer.alloc(65_537);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead !== info.size) throw new Error();
    parsed = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8"));
  } catch {
    throw new AccountMessage("Could not read the Desktop app JSON. Use the path to the downloaded file, or download it again from Google Cloud.");
  } finally {
    await file?.close();
  }
  return readDesktopClient(parsed);
}

async function installationRoot(path) {
  const root = await realpath(resolve(path)).catch(() => undefined);
  if (root) {
    const markers = [
      join(root, "local", "runtime.config.json"),
      join(root, "plugins", "gmail", "plugin.json"),
      join(root, "node_modules", "@abot-ai", "runtime", "plugins", "gmail", "plugin.json"),
    ];
    for (const marker of markers) {
      if (await stat(marker).then(info => info.isFile(), () => false)) return root;
    }
  }
  throw new AccountMessage("Install the Gmail plugin first, then run this command from the directory where you run abot start, or pass --root <that-directory>.");
}

function showAuthorization(url, manual) {
  const printLink = () => {
    console.log("Open this Google sign-in link in a browser on this computer:");
    console.log(url);
  };
  if (manual) return printLink();
  // The URL comes from authorizationUrl, never from the downloaded file or a callback.
  const launchers = {
    darwin: ["/usr/bin/open", [url]],
    linux: ["xdg-open", [url]],
    win32: ["rundll32.exe", ["url.dll,FileProtocolHandler", url]],
  };
  const launcher = launchers[process.platform];
  if (!launcher) return printLink();
  console.log("Opening Google sign-in in your browser. If it does not open, run connect again with --no-browser.");
  const child = spawn(launcher[0], launcher[1], { shell: false, stdio: "ignore", windowsHide: true });
  child.once("error", printLink);
  child.once("exit", code => { if (code !== 0) printLink(); });
  child.unref();
}

module.exports = { chooseDesktopClient, installationRoot, showAuthorization };
