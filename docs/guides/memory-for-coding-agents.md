---
description: Give Claude Code, Codex or another coding agent on this computer read-only access to what you told VOOL to remember.
---

# Let coding agents read your VOOL memory

Coding agents such as Claude Code, Codex, Hermes or OpenClaw can look up what you told VOOL to
remember, read-only, through a small MCP server that comes with VOOL.

## Turn it on

1. In VOOL, open **Settings → Memory** and tick **Let coding agents on this computer read my memory**.
2. Add the VOOL memory server to your agent. Claude Code:

   ```
   claude mcp add vool-memory -- python3 /path/to/vool/apps/vool_memory_mcp.py
   ```

   Any agent that runs MCP servers over stdio works the same way: the command is
   `python3` followed by the path to `apps/vool_memory_mcp.py` in your VOOL folder.

The agent gets two tools: `memory_search` (facts that share words with a question) and
`memory_list` (the newest facts). It cannot save, change or forget anything.

## What to know

* **Off by default.** Until you tick it, every request is refused. Unticking closes it again at
  once, also for an agent that is already running.
* **What the agent reads goes to its own AI model.** If that agent uses a cloud model, the facts it
  looks up are sent to that provider.
* **Forget still wins.** A fact you made VOOL forget is never returned.
* **This computer only.** The server talks to VOOL at `127.0.0.1` and needs a secret that only the
  tick creates (kept in VOOL's data folder). A web page in your browser cannot use it.
* VOOL must be running.
* Search matches words, in any language. It does not understand meaning the way a chat with VOOL
  does: for a real answer, ask VOOL itself.
