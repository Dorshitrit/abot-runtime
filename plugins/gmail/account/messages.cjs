"use strict";

// Only locally authored messages may be shown. Provider, OS and parser exceptions can contain private data.
class AccountMessage extends Error {}

function accountErrorMessage(error, product = "Gmail") {
  if (error instanceof AccountMessage) return error.message;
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

module.exports = { AccountMessage, accountErrorMessage };
