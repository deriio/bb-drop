---
name: bb-drop
description: "Send and receive end-to-end encrypted drops (screenshots, commands, prompts, agent replies, and files) between two paired BB IDEs via `bb bb-drop`."
---

# BB Drop

Use `bb bb-drop` when the user asks to send a note, command, prompt, or file to their paired BB IDE partner, or to check incoming messages in BB Drop.

```sh
bb bb-drop status [--json]
bb bb-drop list [--limit 20] [--json]
bb bb-drop send "<text>" [--kind note|command|agent-reply] [--file <path>] [--json]
```

- Always check `bb bb-drop status --json` first if unsure whether a room is paired.
- Use `--kind command` when sending a command or prompt meant to be run on the partner's machine.
- Use `--file <path>` to attach screenshots, Markdown files, or documents up to 20 MiB.
