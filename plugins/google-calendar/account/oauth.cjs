"use strict";

const { createDesktopOAuth, DESKTOP_SETUP, readDesktopClient } = require("../../gmail/account/desktop-oauth.cjs");
const CALENDAR_MCP_RESOURCE = "https://calendarmcp.googleapis.com/mcp/v1self";
const CALENDAR_READ_SCOPES = Object.freeze([
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  "https://www.googleapis.com/auth/calendar.events.freebusy",
  "https://www.googleapis.com/auth/calendar.events.readonly",
]);
const { authorize: authorizeCalendar, getAccessToken: getCalendarAccessToken } = createDesktopOAuth({
  product: "Calendar", resource: CALENDAR_MCP_RESOURCE, scopes: CALENDAR_READ_SCOPES,
});

module.exports = { DESKTOP_SETUP, CALENDAR_MCP_RESOURCE, CALENDAR_READ_SCOPES, authorizeCalendar, getCalendarAccessToken, readDesktopClient };
