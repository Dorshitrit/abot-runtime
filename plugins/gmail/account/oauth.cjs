"use strict";

const { createDesktopOAuth, DESKTOP_SETUP, readDesktopClient } = require("./desktop-oauth.cjs");
const GMAIL_READ_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const GMAIL_MCP_RESOURCE = "https://gmailmcp.googleapis.com/mcp/v1";
const { authorize: authorizeGmail, getAccessToken: getGmailAccessToken } = createDesktopOAuth({
  product: "Gmail", resource: GMAIL_MCP_RESOURCE, scopes: [GMAIL_READ_SCOPE],
});

module.exports = { DESKTOP_SETUP, GMAIL_MCP_RESOURCE, GMAIL_READ_SCOPE, authorizeGmail, getGmailAccessToken, readDesktopClient };
