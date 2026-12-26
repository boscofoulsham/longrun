# Where longrun v2 is

Updated 26 December 2026, 15:10 London. Branch: `claude/zen-knuth-s2alpl`.

**Done:** v1 cleared out (tag `v1.1.0`). Engine, governor, router, four adapters, plan and job types, gate, commonplace link and fake, state branch, command line, GitHub Actions workflow. Real Claude runs work. Codex CLI works live with OpenAI's open-weight gpt-oss-20b on the build machine.

**Running:** the proof (`evals/bench.ts`): plain agent, longrun, longrun minus one part.

**Next:** harder tasks, ablations, cut what does not help, independent review, README, explainer, merge to main, tag v2.0.0.

**Not run live:** GPT over a ChatGPT plan (device login is blocked by an account setting), Gemini CLI (needs a key), markscheme v3 and commonplace v3 (not released yet; fakes used).

**To continue in a new chat:** read `AGENTS.md`, this file and `docs/DESIGN.md`, then carry on from "Next".
