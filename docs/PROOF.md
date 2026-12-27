# Does longrun help?

26 December 2026. All of it is real models doing real runs. The job tables come from [evals/bench.ts](../evals/bench.ts) and are scored by programs, not by a model. The handover, parallel and impossible-job tests were run with separate small scripts, and the impossible-job figures were read from the logs.

**In short.** On jobs a model can finish in one sitting, longrun used three to six times as many tokens and **did not make the work measurably better**, with any mix of models tried. What it did do: finish every job that was killed half way, move jobs between two labs' models in both directions, and stop instead of claiming an impossible job was done.

## How it was measured

Six ordinary jobs, and long ones, all with invented data: code, research, a growth campaign and a document. "Plain" is one Claude Code session given the same one-sentence goal. A job **passes** only when every essential point is right. Tokens are new tokens: input that was not cached, plus output.

**Read with care:** there are 6 to 22 runs of each set-up, the machine was shared so times are rough, the mix of jobs differs a little between rows, and longrun was being fixed between batches. A gap of two or three passes means nothing.

## Ordinary jobs

| Set-up | Runs | Passed | Average score | Time | New tokens |
| --- | --- | --- | --- | --- | --- |
| Sonnet, plain | 12 | 11 | 0.98 | 70 s | 31k |
| Sonnet, longrun | 22 | 21 | 1.00 | 209 s | 104k |
| Haiku, plain | 18 | 13 | 0.96 | 119 s | 70k |
| Haiku builds and checks, longrun | 12 | 9 | 0.97 | 723 s | 428k |
| Haiku builds, Sonnet checks, longrun | 12 | 10 | 0.99 | 541 s | 344k |

- With Sonnet there was almost nothing left to improve.
- With Haiku the pass rate was 72% plain, 75% with longrun, and 83% with Sonnet checking. That is too close to call on this few runs.
- Plain Sonnet did at least as well as any Haiku set-up, for less than half the tokens of plain Haiku. **A better model was a cheaper answer than a bigger harness.**
- "Haiku builds" is where a run starts. When repairs fail the governor changes model, so Sonnet did some of the building in 7 of the 12 runs in the last row, and Claude Code's default model in 4 of the 12 above it.
- "Done" is not a guarantee. Of the runs longrun called done, 2 of 11 failed the grader in each Haiku row. Plain Haiku said it was finished every time, and 5 of 18 failed.
- longrun can also be too strict: one run in the last row ended "failed" although the grader passed it.

## Switching off one part at a time

| Set-up | Runs | Passed | Average score | Time | New tokens |
| --- | --- | --- | --- | --- | --- |
| Sonnet, everything on (same version) | 12 | 12 | 1.00 | 205 s | 99k |
| Sonnet, no planner | 12 | 12 | 1.00 | 150 s | 84k |
| Sonnet, no checker | 12 | 12 | 1.00 | 182 s | 81k |
| Haiku, no planner | 6 | 4 | 0.98 | 700 s | 418k |
| Haiku, no checker | 12 | 7 | 0.88 | 369 s | 187k |

One of the 12 "no checker" runs scored 0 because Haiku twice could not write a usable plan. An earlier version of full longrun, run in the same batch as some of these, passed 4 of 6 with Haiku at 549k tokens.

| Part | What the test showed | Decision |
| --- | --- | --- |
| Planner | No gain in quality on ordinary jobs. It costs Sonnet 18% more tokens | Kept, because it writes the definition of done and spots an impossible job. `--without planner` for small jobs |
| Checker | No gain with Sonnet. With Haiku, 7 of 12 passed without one, 9 of 12 with Haiku checking and 10 of 12 with Sonnet checking: a hint, not proof | Kept, because without it nothing independent stands behind "done". `--without checker` to save tokens |
| Governor | An impossible job, no planner: 61k tokens and 9 sessions with it, 172k and 24 without. One run each, on slightly different versions | Kept |
| Parallel steps | Three separate jobs in one goal: 215 s against 282 s, for 9% more tokens. One run each. Ordinary plans nearly always had one step | Kept, for work that really is separate |
| Memory, router | **Not measured.** The router did pick models from its own past results in some runs, but nothing here shows it picks better | Kept, unproven |

Cut along the way, because they cost more than they gave: a check after every step, several checking sessions per run, and labs' own subagents inside a step. The first version of v2 used 179k tokens on the Sonnet jobs; this one uses about 104k. Version 1's Claude-only parts went too.

Across all saved runs, 40 of 41 that needed only repairs finished. Of 16 that reached a new plan, 6 finished, so replanning is the weakest part.

## Killed half way

Six Sonnet jobs, each killed once: plain ones 40 seconds after the start, longrun ones 40 seconds after building began.

| | Plain | longrun, then `longrun resume` |
| --- | --- | --- |
| Finished | 1 of 6 (it was done before the kill) | 6 of 6 |
| Passed | 1 of 6 | 5 of 6 |
| Average score | 0.29 | 0.99 |

The plain runs were not restarted by hand. A person could do that; the point is that nobody had to work out where it had got to.

## An impossible job

Asked for something the files could not support, an early version of v2 once ended with a false "Done". Now the plan lists what it will leave out and waits for a person: 4 impossible plans out of 4 were flagged, and 0 of 7 ordinary ones.

## Started on one lab's model, finished on another's

Live, with Claude and OpenAI's open-weight gpt-oss-20b (through Codex CLI, on the build machine). The job is two small tools with a spec, graded by its own program. The first model was stopped soon after its first file existed.

| Start | Finish | What happened | Grader |
| --- | --- | --- | --- |
| Claude Haiku | gpt-oss, then Claude Sonnet | gpt-oss picked up the half-done work. The checker turned it down twice, so the governor moved to Sonnet, which fixed it | every check passed |
| gpt-oss | Claude Haiku | Haiku finished it. The checker found one fault, Haiku fixed it | every check passed |

Sonnet planned and checked both.

## Long jobs

| Long research job | Runs | Score | Time | New tokens |
| --- | --- | --- | --- | --- |
| Haiku, plain | 3 | 0.94 each, none passed | 788 to 971 s | 465k to 514k |
| Haiku, longrun without checker | 1 | 1.00, passed | 888 s | 571k |
| Haiku, longrun without parallel steps | 1 | 1.00, passed | 2,595 s | 1.54M |
| Haiku, longrun without planner | 1 | 1.00, passed | 3,206 s | 1.83M |

This is the best sign that longrun can lift quality, but it is one run each. One more run without the checker built nothing, because the plan was marked as leaving something out and waited for a person; that rule has been tightened since. Full longrun was not finished on this job.

The other long jobs show no gain. On the building job, longrun with Haiku ran out of its token budget at 0.97, and plain Haiku scored about the same; neither passed. On the campaign job plain Haiku and plain Sonnet passed every time, so longrun was not run on it. Plain Sonnet scored 0.99 to 1.00 on all three.

## Not run live

- **GPT through a ChatGPT plan.** The sign-in was refused by an account setting. Codex CLI was run live, with OpenAI's open gpt-oss-20b.
- **Gemini CLI and Antigravity CLI.** No sign-in here. Tested against recorded replies.
- **A real usage limit.** Moving to another lab at a limit was tested with recorded limit messages.
- **A real commonplace server.** longrun cannot sign in to one yet, deployed or on your own machine, so the runs above used local files. On 27 December the links to markscheme v3 and commonplace v3 were tested against their real code, with scripted models. That found faults the fakes had hidden: run state never reached the real server, and a lab name markscheme does not know made it refuse to check. Both are fixed.
- **The GitHub Actions workflow with a real sign-in.**

## Changes to the marking

Three grading points were loosened after first results were in, because they marked down correct work: an invoice date with two fair readings, percentages worked out from the data, and one banned phrase that caught harmless words. That is a choice made with the results in view, so here is the effect.

| Set-up | Passed, first marking | Passed, as published |
| --- | --- | --- |
| Sonnet, plain | 7 of 12 | 11 of 12 |
| Sonnet, longrun | 12 of 22 | 21 of 22 |
| Haiku, plain | 11 of 18 | 13 of 18 |
| Haiku builds and checks, longrun | 6 of 12 | 9 of 12 |
| Haiku builds, Sonnet checks, longrun | 9 of 12 | 10 of 12 |

Every row in the tables of ordinary and killed jobs was marked again with the same final graders. Early trial runs, and older versions of longrun, are left out except where this page says so.

The raw results behind these tables were not saved in this repository, so nobody can recount them from here. Run it again to check them.

## Run it again

```bash
node evals/bench.ts --out /tmp/results --model claude:sonnet --arms=plain,full,-planner,-checker --repeats 2
```
