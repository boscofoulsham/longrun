import type { CommandSpec } from "./args.ts";
import { VERSION } from "../version.ts";
import { Output, type Io } from "./output.ts";

interface CommandModule {
  spec: CommandSpec;
  run: (argv: string[], io: Io) => Promise<number>;
}

/** Loaded on demand so `longrun --help` and `--version` never pull in the agent backends. */
const COMMANDS: Record<string, () => Promise<CommandModule>> = {
  plan: () => import("./plan.ts"),
  approve: () => import("./approve.ts"),
  build: () => import("./build.ts"),
  evaluate: () => import("./evaluate.ts"),
  merge: () => import("./merge.ts"),
  report: () => import("./report.ts"),
  runs: () => import("./runs.ts"),
  demo: () => import("./demo.ts"),
};

const SUMMARIES: [string, string][] = [
  ["plan", "Have the planner write a sprint contract for a goal"],
  ["approve", "Validate and approve a contract written or edited by hand"],
  ["build", "Run an approved contract: workers build, the evaluator decides"],
  ["evaluate", "Run one more evaluation round on an existing run"],
  ["merge", "Merge a passed run into a local branch and re-run the checks there"],
  ["report", "Re-render the reports for a run"],
  ["runs", "List the runs in this repository"],
  ["demo", "Try longrun with no API key: replays a recorded run on a sample repo"],
];

export function topLevelHelp(): string {
  const width = Math.max(...SUMMARIES.map(([n]) => n.length));
  return [
    `longrun ${VERSION}: a long-running agent harness. A planner writes a contract for done, parallel workers build,`,
    "and an evaluator that never saw the work decides whether it ships.",
    "",
    "Usage: longrun <command> [options]",
    "",
    "Commands:",
    ...SUMMARIES.map(([n, s]) => `  ${n.padEnd(width)}  ${s}`),
    "",
    "Options:",
    "  --version  Print the version",
    "  --help     Show this help (also: longrun <command> --help)",
    "",
    "New here? Run: longrun demo",
    "",
  ].join("\n");
}

/** Runs the CLI and returns the exit code. Never throws for expected failures. */
export async function main(argv: string[], io: Io): Promise<number> {
  const [first, ...rest] = argv;
  if (first === undefined || first === "--help" || first === "-h" || first === "help") {
    io.stdout(topLevelHelp());
    return 0;
  }
  if (first === "--version" || first === "-v") {
    io.stdout(`longrun ${VERSION}\n`);
    return 0;
  }
  const load = Object.hasOwn(COMMANDS, first) ? COMMANDS[first] : undefined;
  if (!load) {
    new Output(io).error(`unknown command "${first.slice(0, 40)}"`, 'Run "longrun --help" to list the commands.');
    return 2;
  }
  return (await load()).run(rest, io);
}
