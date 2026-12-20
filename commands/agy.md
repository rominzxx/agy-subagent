---
description: Delegate a task to a Gemini subagent through agy_run
argument-hint: "[--digest] [--tier t] [--model m] [--effort e] <task for Gemini>"
allowed-tools: mcp__plugin_agy-subagent_agy-subagent__agy_run
---

Strip these tokens from the arguments first; the last of each kind wins:
`--digest` or `--no-digest`, `--tier <value>`, `--model <value>`, `--effort <value>`. The rest
is the prompt.
Call `agy_run` with `prompt` set to the prompt and `cwd` set to the project root.
Set `tier`, `model` and `thought_level` to the `--tier`, `--model` and
`--effort` values when given, verbatim; otherwise omit them.
Set `digest: true` only when `--digest` was given; otherwise omit `digest`.
Do not read files first. The subagent reads them itself.
Return its findings and keep every file:line reference.
If the result is `quota_low`, `quota_exhausted` or `throttled`, stop: report
its `reset` time and ask before doing the work yourself.
Arguments: $ARGUMENTS
