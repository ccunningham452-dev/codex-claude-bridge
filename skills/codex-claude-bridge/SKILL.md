---
name: codex-claude-bridge
description: Run an auditable Codex and Claude Code bridge workflow for non-trivial software changes. Use when the user asks to use the bridge, run a Claude review, harden a spec, implement from a reviewed spec, open or prepare a draft PR, run PR review/fix loops, or stop before merge for human verification.
---

# Codex Claude Bridge

Use this skill to drive a two-agent local CLI workflow:

1. write or locate a spec;
2. run Claude spec review until clear or blocked;
3. implement with Codex on a feature branch;
4. run configured verification commands;
5. prepare a supervised draft PR;
6. run Claude PR review until clear or blocked;
7. stop before merge unless the user explicitly asks to merge.

## Preconditions

- Work inside the target Git repo.
- Confirm the current branch with `git branch --show-current`.
- Keep non-trivial changes off the base branch.
- Preserve unrelated user changes. Do not reset, checkout, or delete work you did not make.
- Ensure `codex`, `claude`, `gh`, `git`, and `node` are installed and authenticated.
- Add `.automation/` to the target repo's ignore rules before running the bridge.

## Bridge CLI

Use the local bridge checkout:

```bash
node /path/to/codex-claude-bridge/dist/cli.js <command> --cwd /path/to/target/repo ...
```

Run doctor first:

```bash
node /path/to/codex-claude-bridge/dist/cli.js doctor --cwd /path/to/target/repo
```

Useful commands:

```bash
node /path/to/codex-claude-bridge/dist/cli.js review --cwd /path/to/repo --artifact Planning/spec.md --task "Review this spec"
node /path/to/codex-claude-bridge/dist/cli.js spec-loop --cwd /path/to/repo --spec Planning/spec.md
node /path/to/codex-claude-bridge/dist/cli.js implement --cwd /path/to/repo --spec Planning/spec.md --branch feat/example
node /path/to/codex-claude-bridge/dist/cli.js draft-pr --cwd /path/to/repo --base main --title "feat: example"
node /path/to/codex-claude-bridge/dist/cli.js pr-loop --cwd /path/to/repo --pr 123
node /path/to/codex-claude-bridge/dist/cli.js adjudicate --cwd /path/to/repo --run .automation/runs/<run> --finding F-01 --ruling dismissed --reason "Fixed by commit abc123"
```

## Config

Create `bridge.config.json` in the target repo when defaults are not enough. Model names are passed through to the local CLIs:

```json
{
  "models": {
    "claudeReviewer": "default",
    "codexImplementer": "default"
  },
  "claude": {
    "effort": "high"
  },
  "codex": {
    "effort": "high"
  }
}
```

Use any model aliases accepted by the installed `claude` and `codex` CLIs. Claude effort is passed through `--effort`; Codex effort is passed through `model_reasoning_effort`. Do not claim arbitrary local-model support unless a provider adapter exists for that backend.

## Spec Workflow

1. Write the smallest build spec that can be implemented safely.
2. Pin scope, out-of-scope items, data model, auth/security boundaries, source guards, verification, and do-not-touch surfaces.
3. Run `spec-loop`.
4. Patch only the spec for spec-review findings.
5. Continue until `spec_clear`, `spec_clear_with_disputes`, or blocked.
6. If disputes remain, ask the user to adjudicate before implementation unless they explicitly accept the risk.

## Implementation Workflow

1. Create a feature branch from the configured base branch.
2. Run `implement` against the approved spec.
3. Review `implementation-result.json` and bridge verification output.
4. Run any project-specific verification the bridge did not cover.
5. Commit intentionally if the bridge did not auto-commit.
6. Run `draft-pr` and execute only the supervised commands it returns.

## PR Workflow

1. Run `pr-loop` on the draft PR.
2. Fix every actionable Claude finding.
3. Push only after verification passes.
4. Re-run `pr-loop` after each push.
5. Treat unknown or pending CI as blocked unless the user explicitly allows an override after independent CI verification.
6. Stop at ready-to-merge for human verification.

## Response Contract

Report:

- bridge command and run root;
- terminal bridge status;
- findings and disputes;
- verification commands and results;
- PR URL, if one exists;
- whether merge is waiting for human approval.

Never claim merge readiness until Claude review is clear and CI is accounted for.
