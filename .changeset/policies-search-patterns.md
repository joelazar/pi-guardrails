---
"@aliou/pi-guardrails": patch
---

Policies classify bash arguments the same way path access does: `grep`/`rg`/`git grep` search patterns and `git log -L` ranges are no longer treated as file access, `ssh` remote arguments are ignored, and paths inside `bash -c` and interpreter `-c`/`-e` programs are checked.
