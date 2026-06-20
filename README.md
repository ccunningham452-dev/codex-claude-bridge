# Codex Claude Bridge

Codex Claude Bridge is a local CLI tool for making Codex and Claude Code work together on the same repo.

The basic loop is simple:

1. Codex writes a spec.
2. Claude Code reviews it.
3. Codex fixes the spec.
4. Claude reviews again until the spec is clear.
5. Codex implements on a branch.
6. Claude reviews the pull request.
7. Codex fixes review findings.
8. The bridge stops before merge and leaves a full audit trail.

The useful bit is not one model thinking for longer. It is two different coding agents checking each other's work until the spec and code stop leaking obvious bugs.

Every round is saved on disk. The bridge keeps the loop moving, but it stops before merge so a human still makes the final call.

This is not an API wrapper. It shells out to your local `codex`, `claude`, `git`, and `gh` CLIs using your existing subscriptions and authentication.

## What It Does

- Runs Claude reviews in sanitized snapshots of the target repo.
- Redacts common secret patterns before sending review context.
- Uses schema-validated JSON contracts for review and fix results.
- Tracks every round under `.automation/runs/<run-id>/`.
- Threads prior findings across review rounds so loops converge instead of starting cold.
- Keeps Codex writes sandboxed with `--sandbox workspace-write`.
- Defaults to supervised git behavior: no automatic push, PR creation, comments, or merge.
- Supports spec review loops, implementation from an approved spec, draft PR preparation, PR review loops, and dispute adjudication.

## Requirements

- macOS or Linux shell environment
- Node.js 24+
- `git`
- GitHub CLI: `gh`
- OpenAI Codex CLI: `codex`
- Anthropic Claude Code CLI: `claude`

You must already be logged into the CLIs you want to use:

```bash
codex --version
claude --version
gh auth status
```

## Install From Source

```bash
git clone https://github.com/ccunningham452-dev/codex-claude-bridge.git
cd codex-claude-bridge
npm install
npm run build
npm test
node dist/cli.js doctor --skip-claude-probe
```

Run the full Claude JSON probe when you are ready to spend a small real model call:

```bash
node dist/cli.js doctor
```

## Quick Start

Create a `bridge.config.json` in the repo you want the bridge to operate on:

```bash
cp /path/to/codex-claude-bridge/bridge.config.example.json ./bridge.config.json
```

Review a spec once:

```bash
node /path/to/codex-claude-bridge/dist/cli.js review \
  --cwd /path/to/your/repo \
  --artifact Planning/example-spec.md \
  --task "Review this implementation spec"
```

Run a spec loop:

```bash
node /path/to/codex-claude-bridge/dist/cli.js spec-loop \
  --cwd /path/to/your/repo \
  --spec Planning/example-spec.md
```

Implement an approved spec:

```bash
node /path/to/codex-claude-bridge/dist/cli.js implement \
  --cwd /path/to/your/repo \
  --spec Planning/example-spec.md \
  --branch feat/example
```

Prepare a supervised draft PR:

```bash
node /path/to/codex-claude-bridge/dist/cli.js draft-pr \
  --cwd /path/to/your/repo \
  --base main \
  --title "feat: example"
```

Run a PR review loop:

```bash
node /path/to/codex-claude-bridge/dist/cli.js pr-loop \
  --cwd /path/to/your/repo \
  --pr 123
```

## Commands

```txt
doctor      Check local prerequisites and spawn posture.
review      Run one Claude review pass over an artifact or diff.
spec-loop   Run Claude review and Codex spec-fix rounds until clear or blocked.
implement   Run Codex implementation from an approved spec.
draft-pr    Prepare a draft PR body and exact supervised commands.
pr-review   Run one Claude PR review pass.
pr-loop     Run Claude PR review and Codex fix rounds until clear or blocked.
adjudicate  Record a human ruling for a parked dispute.
```

## Model Configuration

The bridge is intentionally model-name agnostic where the underlying CLIs allow it.

In `bridge.config.json`:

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

- `models.claudeReviewer` is passed to `claude --model` when it is not `"default"`.
- `models.codexImplementer` is passed to `codex --model` when it is not `"default"`.
- `claude.effort` is passed to `claude --effort`; allowed values are `low`, `medium`, `high`, `xhigh`, and `max`.
- `codex.effort` is passed to `codex -c model_reasoning_effort="<value>"`; allowed values are `low`, `medium`, and `high`.

Use any model name that your installed `claude` or `codex` CLI accepts. The bridge does not hard-code a single reviewer or implementer model.

### Local Or Third-Party Models

The current release supports the local Claude Code CLI as reviewer and the Codex CLI as implementer. If your Codex CLI is configured to expose another model alias, you can set that alias as `models.codexImplementer`.

Arbitrary local-model executors such as GLM, Ollama, LM Studio, or custom OpenAI-compatible endpoints need a provider adapter before they are first-class bridge backends. That is the right roadmap direction, but this release should not pretend every local model can drop in without matching the current CLI contracts:

- reviewer backend must return schema-valid `bridge.review_result.v1` JSON;
- implementer backend must write a final JSON result path;
- both backends need controllable sandbox, timeout, and artifact behavior.

## Safety Model

Defaults are intentionally conservative:

- Claude review runs in a sanitized snapshot.
- Claude is restricted to `Read,Grep,Glob`.
- Codex runs with `--sandbox workspace-write`.
- Codex network access is disabled by default.
- Bridge artifacts are written under `.automation/`.
- Git push, PR creation, PR comments, and merge are supervised by default.
- Unknown or pending CI blocks terminal PR clear unless explicitly overridden.
- Disagreements are parked for human adjudication instead of silently waived.

Add this to the target repo's `.gitignore` before the first run:

```gitignore
.automation/
```

## Typical Workflow

Prompt Codex with something like:

```txt
Use the Codex Claude Bridge to spec the next build, run Claude spec review until clear, implement on a feature branch, prepare a draft PR, run Claude PR review until clear, and then stop before merge for my final verification.
```

The bridge will leave artifacts like:

```txt
.automation/runs/<run-id>/
  metadata.json
  loop-state.json
  rounds/
    1/
      claude-prompt.md
      review-result.json
      claude-review.md
      fix-result.json
```

## Public Status

This is early software. It has been used on real projects, but it still assumes:

- you are comfortable with local CLIs;
- you inspect generated PRs before merge;
- you do not run it on repositories containing unredacted secrets outside normal env/secret patterns;
- you treat model output as advisory until code, tests, and CI agree.

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
npm run doctor
```

`npm run doctor` skips the live Claude probe by default. Use `node dist/cli.js doctor` for the full probe.

## License

MIT
