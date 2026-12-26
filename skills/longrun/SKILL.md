---
name: longrun
description: Hand a long job to longrun and look after it. Use when someone gives one goal and wants to walk away (code, research, a growth campaign, a document), or asks about, approves, changes or resumes a longrun run. Works from any AI app that can run a shell command.
---

# longrun

longrun plans the job, asks once for approval, builds with whichever lab's model is set, checks the result with a separate session and keeps its state in git.

1. Check a model is ready: `longrun models`. If none is, say which sign-in is missing and stop.
2. Plan: `longrun "<the goal, in the person's own words>"`. Add `--type research|growth|document|code` only if they said so.
3. Show the person the printed plan: steps, "done when", assumptions, and the notes under "Look at these". Ask for one yes. Do not approve for them unless they already said to go without asking.
   - Changes: `longrun change <run> "<their words>"`.
4. Run: `longrun approve <run> --background --push`. It keeps going when this chat ends, for as long as the machine does. With `--push`, any other machine can carry on with `longrun resume <run> --push`. Flags such as `--model` do not travel: give them again there.
5. Look in: `longrun status <run>`. When it ends, read `longrun report <run>` and tell them the result, what was checked and by whom, and anything marked unproven or skipped.

Rules
- Report what the run says. `needs_you`, `paused` and `failed` are not "done".
- A paused or failed run is safe to resume, on another model if wanted: `longrun resume <run> --model <id>`.
- longrun leaves its work on the branch `longrun/<run>`. Merging, sending, posting, paying and deploying are the person's decisions.
