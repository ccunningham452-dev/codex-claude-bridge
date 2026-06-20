# Twitter Drafts

## Main Post

```txt
I got tired of copy pasting between Codex and Claude Code.

So I built a little bridge between them.

Codex writes the spec.
Claude reviews it.
Codex fixes it.
Claude reviews again.

Then Codex implements the build, opens a draft PR, and Claude reviews that too.

It just keeps going until the work is actually clean.

Everyone is talking about loops at the moment.

The best one I have found is pretty simple:
get two strong models to check each other's work.

One builds.
One reviews.
They disagree.
The work gets better.

I have had it running on a real repo for 12 hours now and it is genuinely working.

Going to open source it.
```

## Short Version

```txt
I built a Codex <-> Claude Code bridge.

Codex writes the spec and code.
Claude reviews it.
Codex fixes.
Claude reviews again.

The best agent loop I have found is not one model talking to itself for longer.

It is two models checking each other's work until the bugs have nowhere easy to hide.
```

## Launch Post With Link

```txt
I open sourced the Codex <-> Claude Code bridge I have been using.

Codex writes specs and code.
Claude reviews.
Codex fixes.
Claude reviews again.

It stores every round, runs for ages, and stops before merge so I still make the final call.

Repo:
https://github.com/ccunningham452-dev/codex-claude-bridge
```
