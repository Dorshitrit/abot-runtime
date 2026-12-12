# Connect your Gmail to ABot

The Gmail plugin lets you search your own mailbox and read individual threads. Google signs you in through your browser using an OAuth client that you create in your own Google Cloud project. You can keep ABot running during setup.

## Connect from Home

Open ABot Home in a local browser on the computer running the Runtime. Choose **Connect Gmail** in the Gmail tile. The wizard links to Google's personal setup for a Desktop app. Keep **Use this client for an AI-powered agent** selected, download the client JSON, and choose the file in ABot. If you already have the JSON, go directly to the file step. Choose your account and approve read-only access on Google's page.

The tile shows up to four recent messages. When more are available, open the list to see the recent messages Google returned, or use **Open Gmail** for your mailbox. The unread count covers the loaded messages. Opening a message marks it as seen in this Home view. Your Gmail read status stays under your control.

Open a subject to read the message in Home. If Google reports withheld conversations, Home shows the minimum count and known reasons. If Google asks for approval, choose **View request**, copy the review reference into an ABot chat on your computer or phone, then check the approval in Home to finish the original read. The previewed mail stays in Home. Use the Gmail options menu to disconnect, or run the local command below.

Home reuses the current account’s inbox preview when you return. Automatic updates check Google at most once every five minutes, including across tabs in the same Runtime. Disconnecting or switching accounts clears the previous preview.

## Connect from the terminal

1. On the computer running ABot, open a terminal in the directory where you run `abot start`. For a project-local npm installation, run:

   ```sh
   node node_modules/@abot-ai/runtime/plugins/gmail/account.cjs connect
   ```

   In a source checkout or a consumer-installed plugin, run `node plugins/gmail/account.cjs connect`.
2. Open the setup link printed by the wizard. Select or create a personal Google Cloud project, enable the Gmail API and Gmail MCP service, choose **Desktop app**, and keep **Use this client for an AI-powered agent** selected. Download the OAuth client JSON and give the wizard its **file path** on your computer. Keep the downloaded JSON outside project and chat files. [Google's personal setup guide](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server)
3. Select your account in the browser and approve read-only Gmail access. Return to the terminal for the connection result. In your next ABot request, try “Find the latest email from my dentist.”

If you already downloaded the JSON, pass `connect --client "/path/to/client.json"`. With `--no-browser`, the wizard prints the Google sign-in URL for you to open on the same computer. Use `--root "/path/to/your/abot-installation"` when running the command from another directory.

## Status and disconnect

Replace `connect` in the same command with `status` or `disconnect`. One account is shared by the Runtime environments using this installation root. Connecting a replacement account invalidates approvals for the previous connection.

Disconnect removes the locally stored grant, invalidates pending Gmail call approvals and cancels local reads, including while ABot is busy. An approval card already displayed by ABot may remain visible; accepting it cannot authorize a new or replacement connection. Google can finish processing a request it already received. Disconnecting does not erase messages already present in a conversation. To revoke Google's grant as well, remove the app from your [Google Account connections](https://myaccount.google.com/connections).

## What ABot can read

- **Search** takes a Gmail query and an optional page token. When Google supplies omission counts and reasons, the result reports their lower bounds for that page. Google’s interactive `/mcp/v1` endpoint can still withhold threads under its data protection policies. An empty page can still have a next page, and reaching the last page only exhausts the matches Google made available.
- **This morning** covers local midnight through the request time, ending before noon. Give a time zone if you want to override the Runtime computer’s zone. The search reports its zone and partial coverage, and checks the timestamp and unread status on each visible message.
- **Read thread** takes one Gmail thread ID. ABot receives selected sender, date, subject, snippet and plain-text body fields with size limits. The result identifies partial coverage and local truncation.
- When Google asks for approval, Gmail saves the pending read and presents an offered choice through a follow-up action in the ordinary ABot approval card, including in Full+. Check the action details on your computer or phone before approving. To grant ongoing access, ask for the specific persistent scope offered by Google and approve that proposal. Rejecting the card stops the action. Google stores any persistent permission. [Google's approval and fallback behavior](https://developers.google.com/workspace/guides/mcp-elicitation)
- The grant is restricted to `gmail.readonly`. The plugin maps two fixed reads. Sending, drafting, changing labels, deleting and invoking arbitrary MCP tools are unavailable in every permission mode.

## Privacy and content screening

The personal client credentials and refresh token stay in owner-restricted local files under `.runtime/gmail-connection/`. They are sent only to Google's token service when needed. A short-lived access token authenticates requests to the official Gmail server. Gmail text retrieved through a chat tool is visible to the configured model provider and can be retained with the normal conversation and its evidence.

Search controls and projected text are screened for known credential and instruction-override patterns. The plugin selects a bounded set of fields, omits attachment payloads and rich content, and labels mail as untrusted external evidence. This local screen can miss malicious wording and can block legitimate text. Messages do not grant execution authority. Review these limits before connecting your mailbox. [Google's security guidance](https://developers.google.com/workspace/guides/configure-mcp-security)

Pending Google forms and their original read arguments expire after 24 hours and belong to the current account. Chat approvals also belong to the originating session. The tool exposes the confirmation text and the offered scopes to prepare the card. Google’s private request state stays on the Runtime computer. If Google’s response to a submitted choice is lost, start a fresh read to check the result.
