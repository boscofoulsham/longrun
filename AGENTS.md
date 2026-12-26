# For agents working on longrun

- Read `docs/DESIGN.md`, then `src/types.ts`: they are the contract. `RESUME.md` says what is done and what is next.
- TypeScript run directly by Node 22.18 or later. No build step, so erasable syntax only. Runtime dependencies: `yaml` and `zod`, no more.
- `npm run check` must pass (types, lint, tests). `npm run eval:tasks` proves the graders.
- No lab or model is named outside `src/adapters/` and `src/config.ts`.
- Unknown usage is never zero. A check that did not run is `skipped`, never passed.
- A new part must earn its place: measure it with `evals/bench.ts` against `plain` and against longrun without it. If it does not help, delete it.
- British English. No em dash characters.
