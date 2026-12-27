## One connection from your AI to your apps

Connect your apps to Zeqqat once, then give your AI a single URL. It works with Claude, ChatGPT, Cursor, Gemini and any other MCP client. Your AI finds the tool it needs, and Zeqqat checks your rules, makes the call and records it.

API keys are encrypted in your own database and never sent to the model. Passwords and tokens in an app's response are removed before the AI sees it.

Zeqqat comes with apps such as Openship, Coolify, GitHub and Umami. You can add any other app that has an OpenAPI spec or its own MCP server.

## Before deployment

Use a self-hosted server. Restrict incoming traffic to your own device before deploying Zeqqat. The first person to register becomes the owner. Keep access restricted until you have created that account.

## After deployment

1. Open the address and create the first account. It owns the install, and everyone else joins with an invite.
2. Connect an app and choose what your AI may do with it: read, create, edit or delete.
3. Copy the MCP URL that Zeqqat gives you into your AI app and sign in when it asks.

Use a domain with HTTPS. AI apps such as Claude only connect over `https`.

## Loops

A loop is a job your AI repeats to move one number, across as many apps as it needs. For example: every week, find the pages that Google shows but nobody clicks, rewrite their titles and check the clicks. Each run starts with what the last one learned.

Zeqqat doesn't start loops by itself. Run one by pasting a line into your AI, or put that line in your AI's own schedule.

## Backups and the install ping

Back up the `zeqqat_db` volume together with the **Encryption key** from the app's environment. Without that key, the API keys you stored can't be read.

OpenShip disables the install ping by default. You can enable it during installation or later in the app’s settings. If enabled, Zeqqat sends zeqqat.com an install ID, version, startup status, connected app types, agent connection status and an approximate call count at startup and daily.

The [Zeqqat documentation](https://zeqqat.com/i/docs) covers permissions, loops and every setting.
