# v0.1.0

Initial public release.

## Included

- `doctor`
- one-off Claude review
- spec review/fix loop
- implementation from approved spec
- supervised draft PR preparation
- PR review/fix loop
- dispute adjudication
- sanitized snapshots
- redaction
- schema-validated Claude review output
- bridge-run verification commands
- per-round artifacts under `.automation/runs`

## Safety Defaults

- Claude review uses read-only tools.
- Codex runs with workspace-write sandboxing.
- Codex network access is off by default.
- Git push, PR creation, comments, and merge are supervised by default.
- Unknown or pending CI blocks terminal PR clear unless explicitly overridden.

## Known Limits

- Reviewer backend is currently Claude Code CLI.
- Implementer backend is currently Codex CLI.
- Arbitrary local model support requires provider adapters.
- Redaction is best-effort and should not replace normal secret hygiene.
