# Publishing Checklist

Use this checklist before making the repository public.

## Repository Prep

- Confirm GitHub URLs use the intended account or organisation.
- Confirm the package metadata:
  - `package.json` `author`
  - `package.json` `repository`, if added
  - `LICENSE` copyright
- Keep these out of git:
  - `.automation/`
  - `node_modules/`
  - `dist/`
  - private review artifacts
  - target-repo specs or customer code

## Verification

```bash
npm install
npm run typecheck
npm test
npm run build
node dist/cli.js doctor --skip-claude-probe
```

Run the live Claude probe once before announcing:

```bash
node dist/cli.js doctor
```

## GitHub

```bash
git init
git add .
git commit -m "feat: publish codex claude bridge"
gh repo create ccunningham452-dev/codex-claude-bridge --public --source=. --remote=origin --push
git tag v0.1.0
git push origin v0.1.0
```

Then add a GitHub release:

```bash
gh release create v0.1.0 --title "v0.1.0" --notes-file docs/RELEASE_NOTES_v0.1.0.md
```

## Post-Launch

- Add screenshots or a short terminal recording.
- Add an install test from a clean machine.
- Add issue templates once external users appear.
- Consider npm publishing only after the GitHub install path is proven.
