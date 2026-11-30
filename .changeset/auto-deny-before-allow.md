---
"@aliou/pi-guardrails": patch
---

Permission gate checks `autoDenyPatterns` before `allowedPatterns`, so an allowed pattern such as `git push` no longer lets `git push --force` past an auto-deny rule.
