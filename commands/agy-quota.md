---
description: Show Gemini quota windows, pace and the tier each task type runs now
allowed-tools: mcp__plugin_agy-subagent_agy-subagent__agy_quota
---

Call `agy_quota` with no arguments.
Report each window in `quota`: remaining %, reset time (also in local time), and pace.
Pace is remaining quota over remaining window time; the lowest pace governs.
Pace below 1 means keep delegating on the fast tier, not stop. Only `quota_low`,
`quota_exhausted` and `throttled` pause delegation; if `stop` is set, say
delegation is paused until `stop.reset`.
Then list `tiers_now` (the tier search, code and review would run now) and the
first model of each chain in `chains`.
If `dead_patterns` or `uncovered` is non-empty, list them and offer to propose
an edit to `~/.config/agy-subagent/tiers.json`; never edit it unasked.
Mention any `warnings`.
