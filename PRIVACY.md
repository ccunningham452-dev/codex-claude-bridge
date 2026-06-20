# Privacy

Codex Claude Bridge is a local CLI tool. There is no hosted bridge service, and the maintainer does not receive telemetry, prompts, code, artifacts, or usage data from this tool.

The bridge does send data to the local CLIs you run:

- `claude` receives sanitized review snapshots and prompts.
- `codex` receives implementation or fix prompts.
- `gh` talks to GitHub when you run PR commands.

Those tools use whatever accounts, subscriptions, providers, and policies you have configured locally.

Bridge artifacts are written under `.automation/` in the target repo. Keep that directory ignored unless you intentionally want to publish an audit artifact.
