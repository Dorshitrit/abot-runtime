#!/usr/bin/env node
"use strict";

const { parseArgs } = require("node:util");
const { resolve } = require("node:path");

const help = "Usage: node plugins/google-calendar/account.cjs status|disconnect [--root <ABot installation>]";

async function run(argv) {
  let args;
  try {
    args = parseArgs({args: argv, allowPositionals: true, options: { root: {type:"string"}, help: {type:"boolean", short:"h"} }});
  } catch { throw new Error(help); }
  if (args.values.help) return console.log(help);
  const [command] = args.positionals;
  if (args.positionals.length !== 1 || !["status", "disconnect"].includes(command) || args.values.root === "") throw new Error(help);
  const { createCalendarHomeService } = require("./src/index.cjs").default;
  const service = createCalendarHomeService(resolve(args.values.root ?? process.cwd()));
  try {
    if (command === "disconnect") {
      await service.disconnect();
      return console.log("Google Calendar is disconnected from this ABot installation.");
    }
    const { connected } = await service.status();
    console.log(connected ? "Google Calendar is connected for read-only access." : "Google Calendar is disconnected.");
  } finally { service.dispose(); }
}

if (require.main === module) {
  run(process.argv.slice(2)).catch(error => {
    console.error(error.message === help ? help : "Calendar could not complete the local account command.");
    process.exitCode = 1;
  });
}
