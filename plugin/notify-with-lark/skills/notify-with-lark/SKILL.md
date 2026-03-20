# Notify with Lark

This skill sends notifications to a Lark (Feishu) bot when certain Claude Code events occur.

## Events monitored

1. **AskUserQuestion** - When Claude asks the user a question via the AskUserQuestion tool
2. **PermissionRequest** - When Claude requests permission to use a tool
3. **Notification** - When Claude Code generates a notification

## Configuration

The plugin uses the `LARK_WEBHOOK_URL` environment variable for the webhook URL.

Set the environment variable before running Claude Code:
```bash
export LARK_WEBHOOK_URL='https://open.feishu.cn/open-apis/bot/v2/hook/your-webhook-token'
```

If the environment variable is not set, the plugin will fail with an error message.

## Message format

Notifications are sent as interactive cards with:
- Event type and details
- Session information
- Action buttons (when applicable)
- Color-coded headers based on event type

## Installation

1. Place the plugin in `~/.claude/plugins/` or project's `plugin/` directory
2. Ensure Node.js is installed
3. The plugin will be automatically loaded by Claude Code

## Development

The main script is `skills/scripts/larkbot-sender.js` which:
- Reads event data from stdin (JSON format)
- Parses the event type and details
- Constructs appropriate Lark card messages
- Sends to the webhook via HTTP POST

Hook configuration is in `hooks/hooks.json`.