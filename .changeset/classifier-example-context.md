---
"@aliou/pi-guardrails": patch
---

The example classifier delegate counts `ask_user` answers as user requests, collapses skill bodies, and replaces the agent's last message with its recent tool calls (`recent_agent_actions`) so it can see scratch paths the agent created.
