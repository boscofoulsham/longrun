# Does longrun help?

26 December 2026. Every number comes from [evals/bench.ts](../evals/bench.ts) running real models, scored by programs, not by a model.

**In short.** For a job that a model can finish in one sitting, longrun costs three to six times as many tokens. With one model doing everything, it did not make the work measurably better. The best result came from a cheap model building and a stronger one checking: 12 of 12 passed. longrun also finished every job that was killed half way, moved jobs between two labs' models in both directions, and stopped instead of claiming an impossible job was done.

## How it was measured

Six ordinary jobs and two long ones, all with invented data: code, research, a growth campaign and a document. "Plain" is one Claude Code session given the same one-sentence goal. A job **passes** only when every essential point is right. Tokens are new tokens: input that was not cached, plus output.

**Read with care:** there are only 6 to 18 runs of each set-up, the machine was shared so times are rough, and longrun was being fixed between batches. A gap of one or two passes means nothing.

## Ordinary jobs

| Set-up | Runs | Passed | Average score | Time | New tokens |
| --- | --- | --- | --- | --- | --- |
| Sonnet, plain | 12 | 11 | 0.98 | 70 s | 31k |
| Sonnet, longrun | 22 | 21 | 1.00 | 209 s | 104k |
| Haiku, plain | 18 | 15 | 0.97 | 119 s | 70k |
| Haiku builds, Haiku checks, longrun | 12 | 9 | 0.98 | 723 s | 428k |
| Haiku builds, Sonnet checks, longrun | 12 | 12 | 1.00 | 541 s | 344k |

- With Sonnet there was almost nothing left to improve.
- With Haiku building and checking its own lab's work, longrun was **no better than plain Haiku**, at six times the tokens. A weak checker gives weak proof: 2 of the 11 runs it called done failed the grader.
- With Sonnet checking, every Haiku run passed. That is the pattern worth using, though 12 of 12 against 15 of 18 could still be luck, and plain Sonnet passed 11 of 12 for a tenth of the tokens.
- longrun can also be too strict: two Haiku-built runs ended "failed", and one of those had passed the grader.

## Switching off one part at a time

| Set-up | Runs | Passed | Average score | Time | New tokens |
| --- | --- | --- | --- | --- | --- |
| Sonnet, everything on (same version) | 12 | 12 | 1.00 | 205 s | 99k |
| Sonnet, no planner | 12 | 12 | 1.00 | 150 s | 84k |
| Sonnet, no checker | 12 | 12 | 1.00 | 182 s | 81k |
| Haiku, no planner | 6 | 4 | 0.98 | 700 s | 418k |
| Haiku, no checker | 12 | 8 | 0.88 | 369 s | 187k |

One of the 12 "no checker" runs scored 0 because Haiku could not write a usable plan twice.

| Part | What the test showed | Decision |
| --- | --- | --- |
| Planner | No gain in quality on ordinary jobs; costs Sonnet about 15% more tokens | Kept, because it writes the definition of done and is what spots an impossible job. `--without planner` for small jobs |
| Checker | No gain with Sonnet. With Haiku building: 8 of 12 passed with no checker, 9 of 12 with Haiku checking, 12 of 12 with Sonnet checking | Kept. Use a checker at least as strong as the builder: `--checker` |
| Governor | An impossible job, no planner: 61k tokens and 9 sessions with it, 172k and 24 without | Kept |
| Parallel steps | Three separate jobs in one goal: 215 s against 282 s, for 9% more tokens. One run each. Ordinary plans nearly always had one step | Kept, for work that really is separate |
| Memory, router | **Not measured.** The router needs results it does not have yet | Kept, unproven |

Cut along the way, because they cost more than they gave: a check after every step, several checking sessions per run, and labs' own subagents inside a step. The first version of v2 used 179k tokens on the Sonnet jobs; this one uses about 104k. Version 1's Claude-only parts went too.

In saved runs that needed only fixing, 35 of 36 finished. Of 14 that reached a new plan, 4 finished, so replanning is a weak part.

## Killed half way

Six Sonnet jobs, each killed after 40 seconds.

| | Plain | longrun, then `longrun resume` |
| --- | --- | --- |
| Finished | 1 of 6 (it was done before the kill) | 6 of 6 |
| Passed | 1 of 6 | 6 of 6 |
| Average score | 0.29 | 1.00 |

The plain runs were not restarted by hand. A person could do that; the point is that nobody had to work out where it had got to.

## An impossible job

Asked for something the files could not support, an early version of v2 once ended with a false "Done". Now the plan lists what it will leave out and waits for a person: 4 impossible plans out of 4 were flagged, and 0 of 5 ordinary ones.

## Started on one lab's model, finished on another's

Live, with Claude and OpenAI's open-weight gpt-oss-20b (through Codex CLI, on the build machine). The job is two small tools with a spec, graded by its own program. The first model was stopped as soon as its first file existed.

| Start | Finish | What happened | Grader |
| --- | --- | --- | --- |
| Claude Haiku | gpt-oss, then Claude Sonnet | gpt-oss picked up the half-done work. The checker turned it down twice, so the governor moved to Sonnet, which fixed it | every check passed |
| gpt-oss | Claude Haiku | Haiku finished it. The checker found one fault, Haiku fixed it | every check passed |

Sonnet planned and checked both.

## Long jobs

| Long research job | Runs | Score | Time | New tokens |
| --- | --- | --- | --- | --- |
| Haiku, plain | 3 | 0.94 each, none passed | 788 to 971 s | about 514k |
| Haiku, longrun without checker | 1 | 1.00 | 888 s | 571k |
| Haiku, longrun without parallel steps | 1 | 1.00 | 2,595 s | 1.54M |
| Haiku, longrun without planner | 1 | 1.00 | 3,206 s | 1.83M |

This is the best sign that longrun can lift quality, but it is one run each, and one more run without the checker produced nothing: the plan was marked as leaving something out and waited for a person. That rule has been tightened since. Full longrun was not finished on this job. On the long building job, longrun with Haiku ran out of its token budget at 0.97; plain Haiku scored 0.90 to 0.98. Neither passed. Sonnet alone scored 0.99 to 1.00 on the long jobs.

## Not run live

- **GPT through a ChatGPT plan.** The sign-in was refused by an account setting. Codex CLI was run live, with OpenAI's open gpt-oss-20b.
- **Gemini CLI and Antigravity CLI.** No sign-in here. Tested against recorded replies.
- **A real usage limit.** Moving to another lab at a limit was tested with recorded limit messages.
- **markscheme v3 and commonplace v3.** Not released yet. Tested against fakes that follow the agreed contracts.
- **The GitHub Actions workflow with a real sign-in.**

## One correction to the marking

Near the end, one rule in the document grader turned out to be wrong: it marked down "£18,500 plus £2,800 for electrics", which is right. The rule was fixed and every saved run, plain and longrun, was graded again. It helped both sides: plain Haiku went from 13 passes to 15.

## Run it again

```bash
node evals/bench.ts --out /tmp/results --model claude:sonnet --arms=plain,full,-planner,-checker --repeats 2
```
