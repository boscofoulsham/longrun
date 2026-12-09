import { saveContract, type Contract } from "../contract/schema.ts";
import { CliError, flag, parseCommandArgs, helpText, REPO_OPTION, type CommandSpec } from "./args.ts";
import { defaultContractPath, readContract, reportError, resolveFrom, resolveRepo, summariseContract } from "./common.ts";
import { BASELINE_NOTE, BASELINE_OPTIONS, reviewBaseline } from "./baseline.ts";
import { Output, type Io } from "./output.ts";

export const spec: CommandSpec = {
  name: "approve",
  summary: "Validate and approve a contract written or edited by hand",
  usage: "approve [contract.yaml] [--strict] [--skip-baseline] [--repo <dir>]",
  description:
    "Checks the contract (schema, references, worker ownership layout) and marks it approved. Build refuses a draft,\n" +
    "so this is the step where a human signs off on the checks that will run on their machine.\n" +
    BASELINE_NOTE,
  options: { ...BASELINE_OPTIONS, ...REPO_OPTION },
  maxPositionals: 1,
};

/** Returns the contract marked approved. Pure so plan and demo share it. */
export function markApproved(contract: Contract, now: Date): Contract {
  return { ...contract, status: "approved", approved_at: now.toISOString() };
}

/** Throws a CliError listing every ownership problem, so a hand-edited contract cannot reach build with overlapping workers. */
export async function assertOwnershipLayout(contract: Contract): Promise<void> {
  const { validateOwnershipLayout } = await import("../core/ownership.ts");
  const issues = validateOwnershipLayout(contract);
  if (issues.length) {
    throw new CliError("workers' owned paths overlap or are ambiguous", {
      hint: "Give each worker paths no other worker can match, then approve again.",
      details: issues,
    });
  }
}

export async function run(argv: string[], io: Io): Promise<number> {
  const out = new Output(io);
  try {
    const parsed = parseCommandArgs(spec, argv);
    if (parsed.help) {
      io.stdout(helpText(spec));
      return 0;
    }
    const repo = await resolveRepo(parsed.values, io);
    const path = parsed.positionals[0] ? resolveFrom(io, parsed.positionals[0]) : defaultContractPath(repo);
    const contract = await readContract(path);
    await assertOwnershipLayout(contract);
    if (contract.status === "approved") {
      out.line(`${path} is already approved${contract.approved_at ? ` (${contract.approved_at})` : ""}.`);
      return 0;
    }
    summariseContract(contract, out);
    await reviewBaseline({ repo, contract, out, strict: flag(parsed.values, "strict"), skip: flag(parsed.values, "skip-baseline") });
    await saveContract(path, markApproved(contract, new Date(io.now())));
    out.line(`Approved ${path}.`);
    out.line(`Next: longrun build ${parsed.positionals[0] ?? ""}`.trimEnd());
    return 0;
  } catch (err) {
    return reportError(err, out, io);
  }
}
