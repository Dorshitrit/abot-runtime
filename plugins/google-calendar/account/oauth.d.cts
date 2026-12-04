export { DESKTOP_SETUP, readDesktopClient, authorizeGmail as authorizeCalendar,
  getGmailAccessToken as getCalendarAccessToken } from "../../gmail/account/oauth.cjs";
export const CALENDAR_MCP_RESOURCE: "https://calendarmcp.googleapis.com/mcp/v1self";
export const CALENDAR_READ_SCOPES: readonly string[];
