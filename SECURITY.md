# Security

Codex Claude Bridge is a local automation tool. It shells out to local CLIs and writes artifacts to the target repository. Treat it with the same care as any tool that can run code and modify files.

## Supported Use

- Run only in repositories you control.
- Review all generated code before merge.
- Keep `.automation/` ignored.
- Do not store real secrets in source files.
- Run `doctor` before using the bridge on a new machine.

## Data Flow

- Claude review context is built from a sanitized snapshot of the target repo.
- Common secret-shaped values are redacted before review prompts and artifacts are written.
- Claude is spawned with read-only tools for review.
- Codex is spawned with workspace-write sandboxing by default.
- GitHub operations use the local `gh` CLI and your local authentication.

## Known Limits

Redaction is a defense-in-depth layer, not a guarantee. If a repository contains secrets in unusual formats, proprietary datasets, customer files, or private production dumps, exclude those paths before running the bridge.

The bridge does not merge by default. Keep that behavior unless you fully understand the risk of autonomous GitHub writes.

## Reporting Issues

Open a private security advisory or contact the maintainer before publishing details for:

- secret leakage through snapshot or prompt artifacts;
- sandbox bypass;
- unsafe GitHub mutation;
- incorrect clear-to-merge classification;
- command injection.

Please include:

- bridge version or commit;
- command run;
- redacted artifact tree;
- expected vs actual behavior;
- operating system and CLI versions.
