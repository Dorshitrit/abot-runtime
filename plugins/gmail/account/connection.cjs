"use strict";

const { pruneReadApprovals } = require("./read-approvals.cjs");
const { createConnectionStore } = require("./connection-store.cjs");
const { beginConnect, completeConnect: publishConnection, cancelPendingConnect, isPendingConnect, disconnect: retireConnection, inspectConnection, readConnectionIdentity, observeConnectionIdentity, withConnection } =
  createConnectionStore("gmail-connection", "gmail_connection_changed");

async function completeConnect(root, ...args) {
  await publishConnection(root, ...args);
  await pruneReadApprovals(root);
}

async function disconnect(root, ...args) {
  await retireConnection(root, ...args);
  await pruneReadApprovals(root);
}

module.exports = { beginConnect, completeConnect, cancelPendingConnect, isPendingConnect, disconnect, inspectConnection, readConnectionIdentity, observeConnectionIdentity, withConnection };
