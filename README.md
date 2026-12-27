# longrun

[![CI](https://github.com/boscofoulsham/longrun/actions/workflows/ci.yml/badge.svg)](https://github.com/boscofoulsham/longrun/actions/workflows/ci.yml)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)

Give it one sentence, approve the plan once, walk away, and come back to work that something other than its author has checked. It is not tied to any AI lab: a job can start on one lab's model and carry on with another's.

```text
$ longrun "Write the two small tools described in SPEC.md, tally.py and best.py."
Steps
 1. Write tally.py and best.py [build-tools] (easy)
Done when
  - tally.py and best.py exist at the repository root.
     $ test -f tally.py && test -f best.py
  - best.py imports the file-reading code from tally.py rather than duplicating it.
     (a separate checker decides)
Assumed
  - A shop whose rows are all skipped is not listed. The skipped line still counts its rows.
Nothing has been built. Next: longrun approve 20261226-1504-69be
```

**New to the idea of a harness?** Read the [one-page explainer](docs/EXPLAINER.md). **Does it help?** Read [the proof](docs/PROOF.md), including where it does not. **How it is built:** [docs/DESIGN.md](docs/DESIGN.md).

Built by Bosco Foulsham, December 2026. Version 1 (Claude only, code only) is at tag `v1.1.0`.

## Set up

You need Node 22.18 or later, git 2.38 or later, and at least one AI command line that is signed in: [Claude Code](https://code.claude.com/docs), [Codex CLI](https://developers.openai.com/codex), [Gemini CLI](https://geminicli.com) (paid key or enterprise licence), [Antigravity CLI](https://antigravity.google), or any command that takes a prompt on standard input.

```bash
git clone https://github.com/boscofoulsham/longrun && cd longrun && npm ci && npm link
```

```bash
longrun models
```

That shows which models are ready. longrun uses your subscriptions: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and `CODEX_API_KEY` bill by the token, so they are ignored unless you set `LONGRUN_ALLOW_API_KEYS=1`.

Then, in the folder you want work done in:

```bash
longrun "One sentence saying what you want"
```

## Change the model with one line

In `longrun.yaml` in your project, or `~/.longrun/config.yaml` for everything:

```yaml
model: codex
```

`auto` (the default) uses the model with the best measured results for that kind of job, and the first ready one until it has at least three results to go on. `claude:haiku` picks a model within a command line. The checker comes from a different lab when one is ready. [longrun.example.yaml](longrun.example.yaml) lists every setting, including how to add your own model.

If a lab's usage limit is reached part way through a step, the next lab's model takes over the same folder and is told what is already there.

## Run it in the cloud

- **GitHub Actions:** copy [.github/workflows/longrun.yml](.github/workflows/longrun.yml) into a repository, add a sign-in as a secret (`CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_AUTH_JSON` or `GEMINI_API_KEY`), and start it from the Actions tab, which works from a phone. Choose `plan`, read the plan, then `approve`.
- **Any cloud agent session:** give the agent [skills/longrun/SKILL.md](skills/longrun/SKILL.md). It works in any app that can run a command.
- **Moving between machines:** with `--push`, the work and its state go to `origin` after every step. On another machine, `longrun resume <run> --push` carries on. Flags do not travel, so give them again there.

## What it does, in order

1. Reads the brief from your memory server, if you have one.
2. One session plans: a few steps and a written definition of done. A plain command decides where one can, and the checker decides the rest. The commands are tried on today's files first, so a broken or already-passing check shows up before you approve.
3. You approve once. The definition of done cannot change after that.
4. Builders work, each in its own copy. Independent steps run at the same time. Steps can branch on what an earlier step found.
5. The commands run in a fresh copy. Then a separate session tries to prove the work wrong.
6. If the check fails, a governor decides: fix, switch model, make a new plan, ask you, or stop and say so.
7. You get a branch and a report. longrun never merges, sends, posts, pays or deploys.

It does code, research, growth campaigns and documents. Each kind has its own planning notes and usual definition of done in [src/jobs](src/jobs). Add your own as `.longrun/jobs/<name>.md`.

## Works with

- **[markscheme](https://github.com/boscofoulsham/markscheme)** as the final gate, through `markscheme verify`. Without it a small built-in checker does the job. To use it, clone it, run `npm ci` there, and put `markscheme: ["node", "/path/to/markscheme/src/cli.ts"]` in `~/.longrun/config.yaml`.
- **[mcp-commonplace](https://github.com/boscofoulsham/mcp-commonplace)** for the starting brief, live run state and lessons learnt. Without it, files in `~/.longrun/memory`. **longrun cannot sign in to it yet**: the server gives tokens only to a browser sign-in, also when it runs on your own machine. So for now jobs stay in local files, and do not show on a dashboard. The link is tested against mcp-commonplace's own stand-in without a sign-in.

## Part of a set

Each works alone. Together they are one setup for running agents:

- [mcp-commonplace](https://github.com/boscofoulsham/mcp-commonplace): the memory, and the live list of jobs.
- [markscheme](https://github.com/boscofoulsham/markscheme): checks whether "done" is true.
- **longrun**: this repo, long jobs that survive being cut off.

## Does it help?

Measured on six realistic jobs. Full tables, limits and the parts that did not help are in [the proof](docs/PROOF.md).

| Set-up | Passed | New tokens per job |
| --- | --- | --- |
| Claude Sonnet, plain | 11 of 12 | 31k |
| Claude Sonnet, longrun | 21 of 22 | 104k |
| Claude Haiku, plain | 13 of 18 | 70k |
| Haiku builds and checks, longrun | 9 of 12 | 428k |
| Haiku builds, Sonnet checks and takes over when stuck, longrun | 10 of 12 | 344k |

- **For a job that fits in one sitting, use a strong model on its own.** longrun costs at least three times as much and the work is not measurably better.
- **Use longrun when the job has to survive.** Six jobs were killed part way: longrun resumed and finished all six, and five passed. Plain sessions left five of six unfinished.
- **Jobs moved between Claude and an OpenAI model**, once in each direction, and both passed.
- **It says when it cannot do something.** An impossible job is flagged before you approve, or stopped.

## Limits

- Commands planned by the model run on the machine longrun is on, with your user's access. Run it somewhere you would let an agent work: a cloud session, a container, a runner.
- A finished run means the listed checks passed and a separate session found no gap. It does not mean there are no bugs. Read the report.
- State from a step that was cut off half way survives on the same machine, not across machines. Another machine starts that step again.
- Not run live yet: GPT through a ChatGPT plan, Gemini CLI, Antigravity CLI, a real usage limit, and the Actions workflow with a real sign-in. These are tested against recorded replies. The links to markscheme and mcp-commonplace are tested against their real code, with scripted models. longrun has never signed in to a real memory server. Codex CLI has run live with the open model gpt-oss-20b.

## Licence

MIT.
