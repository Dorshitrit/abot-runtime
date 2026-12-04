"use strict";

const { createConnectionStore } = require("../../gmail/account/connection-store.cjs");
const { beginConnect, completeConnect, cancelPendingConnect, isPendingConnect, disconnect, inspectConnection, readConnectionIdentity, observeConnectionIdentity, withConnection } =
  createConnectionStore("google-calendar-connection", "calendar_connection_changed");

module.exports = { beginConnect, completeConnect, cancelPendingConnect, isPendingConnect, disconnect, inspectConnection, readConnectionIdentity, observeConnectionIdentity, withConnection };
