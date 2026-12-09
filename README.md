# Issue Machine

Codex-powered issue triage for GitHub repositories. It reviews source code, runs an npm production build when the target project has one, checks high and critical npm advisories when a lockfile is present, avoids open issues, and can post actionable findings with repository labels.

It can also suggest one small, self-contained `good first issue` when no significant new bugs or security findings remain.

## Requirements

- Node.js 20 or newer
- Codex CLI installed and able to run `codex exec`
- GitHub CLI (`gh`) authenticated with permission to create issues in the target repository
- An npm project with dependencies installed if you want the build and npm audit steps

The source review sends repository context to the Codex CLI using the account configured for that CLI.

## Try it locally

From this repository, link the command on your machine:

```powershell
npm link
```

Then change to a target GitHub repository and preview findings:

```powershell
cd C:\path\to\your\repo
issue-machine --dry-run
```

The target directory must be a Git checkout with a GitHub `origin`, unless you pass `--repo=OWNER/REPO`. Make sure dependencies are installed before scanning an npm project.

## Usage

Preview findings without posting:

```powershell
issue-machine --dry-run
```

Review and post new findings:

```powershell
issue-machine
```

Watch continuously, scanning immediately and then every five minutes. Press any key to stop after the current scan finishes:

```powershell
issue-machine --watch
```

Add `--dry-run` to watch without posting, `--interval=10` to scan every ten minutes, or `--repo=OWNER/REPO` to select a repository explicitly.

If the GitHub organization does not use issue types, add `--no-issue-type`; labels are applied only when those labels already exist in the repository.

## What it checks

- Source code for concrete bugs and security issues
- `npm run build` output when the target project defines a build script
- High and critical findings from `npm audit` when the target has an npm lockfile
- Open GitHub issue titles and scanner fingerprints to reduce duplicates
- One beginner-friendly task when there are no significant new findings

It does not edit the target repository. It only creates GitHub issues when run without `--dry-run`.

## License

GNU Affero General Public License v3.0 or later. See [LICENSE](LICENSE).
