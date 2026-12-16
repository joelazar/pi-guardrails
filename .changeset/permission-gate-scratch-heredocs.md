---
"@aliou/pi-guardrails": patch
---

The permission gate no longer flags a direct `rm -rf` whose targets are all named scratch paths (`/tmp`, `/private/tmp`, `/var/folders`, `$TMPDIR`, or a variable assigned only from `$(mktemp)` in the same command). Wildcard sweeps like `/tmp/*`, `..` segments and wrapped forms (`xargs rm`, `sudo rm`) still prompt. Regex patterns no longer match the bodies of `cat > file <<EOF` heredocs, unless the same command runs or chmods the written file.
