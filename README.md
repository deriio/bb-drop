# BB Drop

End-to-end encrypted **screenshot, command, prompt, agent-reply, and file bridge** between two BB IDEs (macOS ↔ Windows ↔ Linux) via your own free **Cloudflare Worker + D1** relay.

## Features
- **E2EE by default:** Messages and files are encrypted on the client with AES-256-GCM (`roomSecret` never leaves your rooms permanently; the relay only sees ciphertext).
- **6-digit pairing:** Generate a one-time 6-digit code (`482-917`) or a 1-paste invite string (`bbdrop://482917@https://...`). No IP addresses, ports, or firewall prompts.
- **Offline delivery:** Works even when one laptop is closed or sleeping, and across different networks.
- **Built for BB IDE:**
  - `Cmd+V` / `Ctrl+V` screenshots and drag-and-drop files (`.md`, docs, images up to 20 MiB).
  - **1-click handoff to an agent:** spawn a new thread or send into an existing thread with the screenshot/file already attached.
  - **1-click forward from any BB thread:** send an agent reply or prompt straight to BB Drop via the message action button.

## 1. Deploy your free Cloudflare Relay (2 minutes, no credit card needed)

```bash
cd relay
npm install
npx wrangler login
npx wrangler d1 create bb-drop-db
```

Copy the `database_id` printed by Wrangler into `relay/wrangler.toml`, then run:

```bash
npm run db:init:remote
npm run deploy
```

Wrangler will print your Worker URL, e.g. `https://bb-drop-relay.<your-subdomain>.workers.dev`.

## 2. Install the plugin in both BB IDEs

```bash
bb plugin install /path/to/bb-drop
```

1. Open **BB Drop** in the left sidebar.
2. On machine A: **Создать комнату** → paste your Worker URL + your name → copy the `bbdrop://...` invite string.
3. On machine B: **Войти по коду** → paste the invite string + your name → done!
