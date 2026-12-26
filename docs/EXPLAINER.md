# What is a harness?

*One page, in plain English, using longrun as the example.*

**An AI model only does one thing: it reads text and writes the next bit of text.** It cannot open a file, remember yesterday or notice that it is wrong. The harness is the ordinary software around it that does those things. The model is the engine. The harness is the rest of the car: steering, brakes, fuel gauge and dashboard.

There are two layers, and it helps to keep them apart.

- **The inner harness** runs one working session. It gives the model tools, runs the command the model asks for, shows it the result, and goes round again until the model stops. Claude Code, Codex and Gemini CLI are inner harnesses. The labs build these well, so longrun uses them as they are.
- **The outer harness** looks after a whole job, which may take many sessions, several hours and more than one lab's model. That is longrun.

## What goes wrong without the outer layer, and what longrun does

| When you hand an agent a big job | longrun's answer |
| --- | --- |
| "Done" is just the agent's opinion of its own work | It writes down what done means before starting. Commands check it in a clean copy, and a second session tries to prove it wrong |
| The session dies, or the plan's usage runs out half way | Every event goes into a log on disk. Any machine can read the log and carry on, with another lab's model if need be |
| It goes round in circles, spending as it goes | A governor counts rounds without progress: fix, change model, change plan, then stop and say so |
| You have to sit with it | One question, at the start: is this the right plan? |
| You are tied to one supplier | The plan, the log and the work are plain files and git. Changing model is one line |

## One job, start to finish

You type one sentence. A model reads your files and writes a short plan and a list of checks. You say yes. Builders do the steps, each in its own copy so they cannot trip over each other. Commands run the checks. A fresh session, from a different lab where possible, looks for what is missing. If something is, it is fixed and checked again. You get a branch and a report. Nothing is merged, sent or paid for without you.

## The part most people get wrong

It is tempting to think more harness means better work. Mostly it means more cost. When I tested longrun on six ordinary jobs, a strong model on its own passed 11 of 12. With longrun around it, it passed 21 of 22, for more than three times the usage. That is not a real difference. A cheaper model gained little too: 13 of 18 alone, 10 of 12 with longrun and a stronger model checking.

It paid off somewhere else. **Survival:** I killed six jobs part way. longrun picked up and finished all six; the plain sessions left five unfinished. **Swapping:** a job started on Claude was carried on by an OpenAI model, and the other way round. **Honesty:** given an impossible job, it now says so before starting. An early version did not: it said "done". That is why I test it.

So the skill is not adding parts. It is **knowing what each part is for, switching it off, and measuring whether anyone would notice**. Every part of a harness is a bet that the model cannot do something by itself. Models improve, so the bets go out of date, and the parts should go too.

## If someone asks you one question about it

*"Why not just use Claude Code?"* For a job that fits in one sitting, do. longrun runs Claude Code underneath. It earns its place when the job has to survive something: a crash, a usage limit, a change of supplier, or your not being there to ask "are you sure that's finished?"
