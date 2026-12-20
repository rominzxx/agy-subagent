---
description: Web-grounded lookup through a Gemini subagent
argument-hint: "[--digest] [--tier t] [--model m] [--effort e] <question to research>"
allowed-tools: mcp__plugin_agy-subagent_agy-subagent__agy_run
---

Strip these tokens from the arguments first; the last of each kind wins:
`--digest` or `--no-digest`, `--tier <value>`, `--model <value>`, `--effort <value>`. The rest
is the prompt.
Call `agy_run` with `prompt` set to the question and `task_type: "search"`.
Set `tier`, `model` and `thought_level` to the `--tier`, `--model` and
`--effort` values when given, verbatim; otherwise omit them.
Set `digest: true` only when `--digest` was given; otherwise omit `digest`.
Return the reply with every source URL verbatim.
Do not add sources the reply does not name.
If the result is `quota_low`, `quota_exhausted` or `throttled`, stop: report
its `reset` time and ask before doing the work yourself.
Arguments: $ARGUMENTS
