# Where longrun v2 is

Updated 27 December 2026. Version 2.0.0.

**Done:** engine, governor, router, adapters, job types, gate, memory link, state branch, command line, GitHub Actions workflow, tests, evals, independent reviews. Results are in [docs/PROOF.md](docs/PROOF.md). Version 1 is at tag `v1.1.0`.

**Next, in order of value:**

1. Run it live on GPT through a ChatGPT plan, and on Gemini, once those sign-ins exist.
2. Sign in to commonplace. The links to markscheme v3 and commonplace v3 pass against their real code (`tests/real-*.test.ts`), but a real server, deployed or local, needs a browser sign-in that longrun cannot do. Until then jobs stay in local files.
3. Find jobs where one session really fails, and measure there. On ordinary jobs longrun showed no quality gain.
4. Improve replanning, which rescued only 6 of 16 runs, or cut it.
5. Measure the router and memory, which are still unproven.

**To continue in a new chat:** read `AGENTS.md`, this file and `docs/DESIGN.md`, then start at "Next".
