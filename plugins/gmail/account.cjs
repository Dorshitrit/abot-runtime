#!/usr/bin/env node
"use strict";

const { parseArgs } = require("node:util");
const { beginConnect, completeConnect, disconnect, inspectConnection } = require("./account/connection.cjs");
const { authorizeGmail } = require("./account/oauth.cjs");
const { chooseDesktopClient, installationRoot, showAuthorization } = require("./account/local-setup.cjs");
const { AccountMessage, accountErrorMessage } = require("./account/messages.cjs");

const help = `Manage Gmail for this ABot installation.

  node plugins/gmail/account.cjs connect [--client <desktop-client.json>] [--no-browser]
  node plugins/gmail/account.cjs status
  node plugins/gmail/account.cjs disconnect

Run from the directory where you run abot start, or pass --root <that-directory>.
For the npm-bundled plugin, use node node_modules/@abot-ai/runtime/plugins/gmail/account.cjs.
Connect signs in with your own Google Desktop app and requests read-only Gmail access.
Disconnect immediately removes local access. You can also remove the grant in your Google Account.`;

async function run(argv) {
  let args;
  try {
    args = parseArgs({ args: argv, allowPositionals: true, options: {
      client: { type: "string" }, root: { type: "string" },
      "no-browser": { type: "boolean" }, help: { type: "boolean", short: "h" },
    } });
  } catch {
    throw new AccountMessage("Unknown or incomplete Gmail option. Use --help for available commands.");
  }
  const [command] = args.positionals;
  if (args.values.help || !command || command === "help") return console.log(help);
  if (args.positionals.length !== 1 || !["connect", "status", "disconnect"].includes(command))
    throw new AccountMessage("Choose one Gmail command: connect, status, or disconnect.");
  if (command !== "connect" && (args.values.client !== undefined || args.values["no-browser"]))
    throw new AccountMessage("--client and --no-browser are available with connect.");
  if (args.values.root === "" || args.values.client === "") throw new AccountMessage("Supply a directory after --root or a file after --client.");
  const root = await installationRoot(args.values.root ?? process.cwd());
  if (command === "status") {
    const status = await inspectConnection(root);
    return console.log(status.connected ? "Gmail is connected for read-only access." : "Gmail is disconnected.");
  }
  if (command === "disconnect") {
    await disconnect(root);
    return console.log("Gmail is disconnected from this ABot installation.");
  }
  const client = await chooseDesktopClient(args.values.client);
  const pendingId = await beginConnect(root);
  const credentials = await authorizeGmail(client, {
    signal: AbortSignal.timeout(5 * 60_000),
    showAuthorization: url => showAuthorization(url, args.values["no-browser"]),
  });
  await completeConnect(root, pendingId, credentials);
  console.log("Gmail is connected. You can now ask ABot to search or read your email.");
}

if (require.main === module) {
  run(process.argv.slice(2)).catch(error => {
    console.error(accountErrorMessage(error));
    process.exitCode = 1;
  });
}
