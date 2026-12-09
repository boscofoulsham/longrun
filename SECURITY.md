# Security

## Reporting a vulnerability

Please report it privately with a GitHub private security advisory on this repository (Security tab, "Report a vulnerability"). Do not open a public issue for something exploitable. You will get a reply within a few days.

## Threat model

longrun runs coding agents and shell commands, so it is worth being plain about what it does and does not protect.

- **Ownership is enforced on commits.** A worker may only change the paths the approved contract gives it. The harness checks every worker commit and rejects unowned paths, reserved paths (the harness's own files), symlinks and submodules. The prompt is not the control; the git check is.
- **Worktrees are not a sandbox.** A worker with shell access can still write outside its worktree on the host. Tool profiles narrow what each backend allows (read, check, edit), but for untrusted goals or repositories run longrun inside a container or a disposable VM.
- **No push, no web.** No tool profile allows `git push`, remote changes or web access, and longrun never pushes. Merging is local and only into a branch you name or the default `longrun/<runId>/result`.
- **Check commands are code you approve.** Acceptance checks run through the shell. They come from the contract, so read the contract before approving it. Checks run with secrets (`ANTHROPIC_API_KEY`, `GH_TOKEN`, `GITHUB_TOKEN`, and any variable ending in `_TOKEN`, `_KEY` or `_SECRET`) removed from their environment.
- **Untrusted data is fenced.** Repo files, memory, diffs, check output and earlier agent output are placed in `<untrusted-data>` fences in prompts, with any closing tag inside them neutralised, and the system prompts say they are data. This reduces prompt injection. It does not eliminate it, which is why the controls above do not depend on the model behaving.
- **Recordings are scrubbed.** Recorded sessions have secrets removed before they are written, so recordings can be committed and replayed in CI. Check a recording before you publish one from a private repository.

Out of scope: vulnerabilities in the Claude Agent SDK, the Claude CLI or your model provider, and attacks that need you to approve a malicious contract.
