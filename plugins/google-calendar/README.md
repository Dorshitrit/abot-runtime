# Connect Google Calendar to ABot

The Calendar card highlights the next event on your primary calendar and previews the two that follow. **View day agenda** opens the highlighted date, including meetings that already ended. Choose another date or load the next page for a busy day. Times follow the browser's time zone, and all-day events keep their calendar dates. The external-link icon opens Google Calendar in a new tab.

Home reuses the current account’s event preview when you return. Automatic updates check Google at most once every five minutes, including across tabs in the same Runtime. Disconnecting or switching accounts clears the previous preview.

## Connect from Home

1. Open ABot Home on the computer running the Runtime. Choose **Connect Google Calendar**.
2. Follow the wizard's personal setup link, select a Google Cloud project and create a **Desktop app** OAuth client. Keep **Use this client for an AI-powered agent** selected.
3. Download the Desktop client JSON and select it in the wizard. Complete Google's consent screen using the same Google account that owns the personal client. The wizard requests permission to read calendars, events and availability.

Calendar and Gmail have independent connections. Calendar's local account files live under `.runtime/google-calendar-connection/` in the Runtime installation. The Home preview calls Calendar directly. Calendar content retrieved in chat is sent to the configured model as external data. Details are bounded and some events can be unavailable under Google's access rules.

## Use Calendar in chat

You can list calendars, list events in a date range, read a specific event, search the primary calendar by topic, and look for available meeting times. For example, ask “What meetings do I have tomorrow?” or “When is my next design review?” Availability results identify participants whose calendars Google could check and those it omitted. The plugin only exposes these five read operations.

## Disconnect

Open the Calendar card’s **⋯** menu, choose **Disconnect account…**, then confirm. To disconnect directly from the computer running ABot, run the command in the directory where you run the Runtime:

```sh
node node_modules/@abot-ai/runtime/plugins/google-calendar/account.cjs disconnect
```

Use `status` to check the connection. In a source checkout, use `node plugins/google-calendar/account.cjs`. Disconnecting immediately retires this installation's Calendar grant and cancels pending sign-in and active reads. Google Account settings manage revocation at Google.

[Google's Calendar MCP setup guide](https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server) · [Calendar MCP tool reference](https://developers.google.com/workspace/calendar/api/v3/reference/mcp)
