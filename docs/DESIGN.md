# longrun v2 design

26 December 2026. Types are in `src/types.ts`; this page says who does what and why. v1 is at tag `v1.1.0`.

## The idea

You give one sentence. A planner turns it into a graph of steps and a written definition of done. You approve once.
Builders work on the steps, in parallel where steps are independent. Commands and a separate checker decide whether it is done.
Every step is written to a log, so any machine, using any lab's model, can pick the run up where it stopped.

## What longrun owns, and what it leaves alone

| longrun owns (spans labs, or must outlive a session) | Each lab's own tool does better, so longrun stays out |
| --- | --- |
| the plan graph, resume, handover between steps | the inner loop: reading, editing, running tools |
| the definition of done and who may say "done" | context compaction and caching |
| choosing a model, and moving when a lab hits its limit | the tool set, sandbox and permissions |
| budgets and the loop governor | subagents, `/goal` and workflows inside one step |
| one format for results, usage and failures | sign-in |

Why, from the research (all read at the source on 26 Dec 2026):

- **The harness changes cost far more than success.** [HarnessTax](https://arxiv.org/abs/2612.05657) (3 Dec 2026, 8 models, 3 harnesses, 4 benchmarks): cost gaps were detectable in 51 of 72 comparisons, success gaps in 2, and none of those 2 survived correction. Median extra cost 1.33x, up to 5.1x. Codex subagents cost 3.0x on Terminal-Bench 2.0 with no gain. So v2 adds little to each prompt, turns lab subagents off by default and defaults to few steps.
- **Remove parts one at a time.** [Anthropic, March 2026](https://www.anthropic.com/engineering/harness-design-long-running-apps): with a newer model they dropped sprints and context resets, kept the planner, and moved the evaluator to the end. The evaluator pays only when the task is beyond what the model does reliably alone. So the checker runs at the end, and every part can be switched off (`--without`) and measured.
- **Files, not chat, carry state.** [OpenAI, February 2026](https://openai.com/index/harness-engineering/): anything the agent cannot see in the repository does not exist for it. Plans and progress are versioned files.
- **A lab's own loop is not proof.** Claude Code's `/goal` judge reads the transcript and runs no commands. Claude workflows fail, rather than pause, at a usage limit under `claude -p`. Codex goals live in one thread. None can move to another lab.
- **Gemini CLI is now for paid keys and enterprise licences.** Its README (0.74.1) says individual sign-in moved to Antigravity CLI on 18 June 2026. So there is an adapter for each, and a generic one for whatever comes next.

## Modules

```text
src/types.ts                 the contract
src/config.ts                longrun.yaml, built-in models, `loadConfig(repo, flags)`
src/router.ts                `Router`: which model does this job, and what to do when a lab is out of usage
src/adapters/process.ts      spawn with timeout, group kill, env allowlist, secret scrub, log file
src/adapters/{claude,codex,gemini,antigravity,generic,fake}.ts, index.ts
src/plan.ts                  plan schema (zod), parse, validate, hash, how it is shown for approval
src/prompts.ts               builder, planner and checker prompts
src/jobs.ts, src/jobs/*.md   job types: what to plan for, and the default definition of done
src/store/log.ts             the event log on disk, run folders, lock
src/store/checkpoint.ts      copies run state to a git branch and back, push and fetch
src/store/git.ts             worktrees, commits, merges
src/engine/state.ts          pure: fold events into state, which nodes are ready
src/engine/governor.ts       pure: repair, switch, replan, ask or stop
src/engine/run.ts            the loop
src/gate.ts                  runs the done commands, then the checker (contract B)
src/links/commonplace.ts     contracts A and C over MCP, or local files
src/links/live.ts            the live record: every update is queued in the run folder, sent in order, and sent again if it did not arrive
src/lessons.ts               what this run should teach the next one
src/report.ts                the report, and what `status` prints
src/cli.ts                   commands
```

## How a run goes

1. **Brief.** `memory_brief` for the goal (contract C). Nothing if memory is off or down.
2. **Plan.** One read-only session writes the plan. The harness validates it and tries each done command once in a throwaway copy: one that already passes, or cannot start, is reported next to the plan. Commands are existing ones (tests, build, lint) or one short line. Four reviews in a row found shell that loses a failure, so longrun does not try to judge shell: a command with more than one line, a loop, `;`, `||`, `$( )` (except a plain `wc` count) or a `!` joined to another test is thrown away and the checker decides that claim. A pipe still hides what comes before its last command. The planner writes no test programs: the list cannot change after approval, so a wrong one could never be put right, and it once failed a correct piece of work.
3. **Approve once.** Status `needs_you` with the question. The plan's hash is approved; the done list can never change afterwards.
4. **Build.** Ready steps run at the same time, up to `parallel`, each in its own git worktree cut from the work branch. A step's reply ends with `OUTCOME: <word>`, which later steps can branch on. Finished work is committed by the harness and merged in turn.
5. **Check.** When no step is left: every done command in a fresh checkout; if all pass, `markscheme verify` (or the built-in stand-in) in a fresh session, from another lab where possible. It uses the result with inputs of its own, and only a plain "complete" passes. It answers in plain lines, because a small model that had checked well kept getting a bracket of JSON wrong. If a line is missing, or its verdict is not one of the words asked for, it is asked once more, and what it said the first time still counts; after that the run needs a person. It never sends the work back, since it says nothing about the work.
6. **Decide.** Passed: done. Failed: the governor picks repair, switch model, replan, ask the person or stop. Repairs and replans add steps to the same graph.
7. **Finish.** Report, lessons written back, live run closed. The result is a branch. longrun never merges, sends, posts or spends.

## Rules

- **The log is the truth.** State is a fold over `events.jsonl`. A step without `node.done` runs again after a crash.
- **The live record is a queue, not a call.** An update is written to `live.jsonl` before it is sent, and stays there until the server has it. A run killed between logging its end and queuing it is put right by the next `resume`. A lost answer is settled by reading the run's events back, so nothing is recorded twice. What never arrived is said in the terminal and the report.
- **Usage limit** (`limit`, `auth`): that lab rests until its reset time (default 60 minutes) and the same step goes on, in the same worktree with the work so far, on another lab's model. No lab left: wait if the budget allows, otherwise finish `paused`, resumable.
- **Busy** (`transient`): wait and retry the same model, twice.
- **Unknown is not zero, skipped is not passed.** A session that reports no usage is counted as unknown. A run whose claims nobody could check finishes `needs_you`, not `done`.
- **Governor.** Same failures twice: switch model. A third time: replan with a written reason. Again: stop. If all that is left is what the checker twice could not tell, the person is asked: that is a fault in the claim, and rebuilding cannot settle it (it once rebuilt correct work five times). Fewer failures each round counts as progress. Hard stops: 6 check rounds, 2 replans, and the time, token and session budgets.
- **One machine at a time.** Two reviews in a row found faults in keeping several machines in step, so longrun no longer tries. `status` and `report` show the newest copy and change nothing. `approve`, `change`, `resume` and `cancel` take the run over: the copy that got further is used, the other is kept in `.longrun/aside`, and commits a person made on the branch are kept under another name.
- **A repository is not trusted to speak for its owner.** It cannot set what runs, what is pushed or what is switched off. Reviews kept finding ways round that rule, so nothing of the owner's lives in the repository any more. It may bring plain job types in `.longrun/jobs/*.md`; longrun refuses to start if anything else under `.longrun` is committed or linked. Local memory is in `~/.longrun/memory`. Flags are kept in `~/.longrun/mine/<id>.json`, hold for the rest of the run on this machine, and do not travel. On another machine, give them again. Without an id, commands only pick runs that have a file there. Naming a run that came with a repository means trusting its plan, just as running its tests would. A job type it brings is shown before approval, and adds to the checker's notes without replacing them.
- **"Read only" is a request, not a wall, on Claude, Gemini and Antigravity:** planners and checkers have a shell there. They work in a throwaway checkout, so nothing they change is kept. Codex has a real read-only sandbox.
- **A plan may not shrink the goal quietly.** What it will not deliver goes under `left_out`, is shown first, and is repeated in the result. `--yes` does not agree to it: the run waits for a person. Without this, an impossible job once ended as "Done".
- **Outside actions** (send, post, pay, deploy) are never steps. Growth jobs produce drafts and list what a person must do.

## Run folder

`<repo>/.longrun/runs/<id>/`: `events.jsonl`, `plan.yaml`, `report.md`, `brief.md`, `logs/`. Work branch `longrun/<id>`. State branch `longrun-state/<id>` holds `events.jsonl`, `plan.yaml`, `plan.md`, `report.md`, `live.jsonl` (updates for the memory server) and `live.json` (how many of them arrived), and nothing else: logs stay, and `brief.md` comes from private memory. With `--push` both go to `origin` after approval and after every step, so a new machine can `longrun resume <id>`. If a push fails, the result says the work is not on origin and the command exits 1.
