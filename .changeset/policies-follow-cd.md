---
"@aliou/pi-guardrails": patch
---

Policies now resolve relative bash paths against earlier `cd` targets, so `cd ~/.aws && cat credentials` is checked as `~/.aws/credentials`. Paths after a `cd` that cannot be tracked (`cd "$DIR"`, `cd -`) are checked as unresolved. Path access now also follows `cd x || exit`.
