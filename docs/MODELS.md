# Model Configuration

The bridge has two model roles:

- reviewer: Claude Code CLI, used for spec and PR review;
- implementer: Codex CLI, used for spec fixes and code changes.

Configure them in the target repo's `bridge.config.json`:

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

## Pass-Through Model Names

When `claudeReviewer` is not `"default"`, the bridge passes it to:

```bash
claude --model <claudeReviewer>
```

When `codexImplementer` is not `"default"`, the bridge passes it to:

```bash
codex --model <codexImplementer>
```

That means users can choose any model alias supported by their installed CLIs. The bridge does not need to know every model name in advance.

## Claude Effort

`claude.effort` is passed to:

```bash
claude --effort <level>
```

Allowed values:

```txt
low
medium
high
xhigh
max
```

The default is `high`. Use `xhigh` or `max` for Claude only when you want slower, more expensive review.

## Codex Effort

`codex.effort` is passed to Codex as a config override:

```bash
codex exec -c model_reasoning_effort="<level>"
```

Allowed values:

```txt
low
medium
high
```

The default is `high`.

The public bridge currently validates Codex effort as `low`, `medium`, or `high`. If a newer Codex CLI supports additional reasoning effort values, add them to the bridge validator before advertising them in config examples.

## Local And Third-Party Models

This release does not claim arbitrary local model support.

Local or third-party models can work only when they are exposed through the supported CLIs and satisfy the same contracts:

- reviewer output must validate as `bridge.review_result.v1`;
- implementer output must produce the expected final JSON result;
- spawn behavior must support timeout, sandbox, artifact, and retry semantics;
- review and fix prompts must preserve the bridge's convergence rules.

Future provider adapters should make this explicit with config like:

```json
{
  "providers": {
    "reviewer": {
      "kind": "claude-cli",
      "command": "claude"
    },
    "implementer": {
      "kind": "codex-cli",
      "command": "codex"
    }
  }
}
```

Do not advertise GLM, Ollama, LM Studio, or OpenAI-compatible local endpoints as drop-in backends until a real adapter exists and is tested.
