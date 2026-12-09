// Ownership: which worker may change which paths. Enforced on every worker commit (checkOwnership)
// and checked statically when a contract is planned or loaded (validateOwnershipLayout).
import { RESERVED_PATHS } from "../contract/schema.ts";
import type { Contract, Worker } from "../contract/schema.ts";
import type { ChangedPath } from "./git.ts";
import { globsIntersect, globTokens, matchesAny } from "./glob.ts";
import type { OwnershipViolation } from "./types.ts";

const SYMLINK_MODE = "120000";

/**
 * Names refused as a path segment at any depth, compared after foldSegment. ".git" would let a worker
 * plant git metadata. Claude Code reads ".claude" (settings, hooks, rules), CLAUDE.md, CLAUDE.local.md
 * and AGENTS.md (instructions it injects unfenced) and ".mcp.json" (MCP servers, which run code): sessions
 * load only user settings and no MCP config, but a worker must still not be able to leave such files for
 * later sessions, the evaluator or the user's own Claude Code to pick up.
 */
const RESERVED_SEGMENTS: readonly string[] = [".git", ".claude", "claude.md", "claude.local.md", "agents.md", ".mcp.json"];
const GITLINK_MODE = "160000";

/**
 * Static checks on a contract: two workers whose patterns could match the same path, or patterns
 * that are identical, or one a directory prefix of another. Returns human-readable issues (empty = ok).
 * Conservative: may reject layouts that would in fact be disjoint.
 *
 * Overlap is decided on the patterns' languages: two patterns overlap when some path matches both,
 * and the issue names such a path. This covers identical patterns, a literal path inside another
 * worker's glob ("src/parse.ts" and "src/**"), nested "**" prefixes ("src/**" and "src/core/**") and
 * leading-"**" patterns. Letters are compared without case, so "src/A.ts" and "src/a.ts" count as
 * overlapping: on a case-insensitive file system they are the same file.
 *
 * Rules for a single pattern:
 *   - no absolute paths, backslashes, empty, "." or ".." segments, or trailing slash;
 *   - the first segment must contain at least one literal character ("*", "**", "?" or "*\/**" would
 *     hand one worker the whole repo), except that "**\/<literal path>" is allowed, e.g.
 *     "**\/package.json": a leading "**" must be followed by a specific file name, never a wildcard;
 *   - it must not be able to match a reserved path (.git, .longrun, .traces, the handoff and
 *     progress files) or anything inside one. Dotfiles are not special, so "*.md" is refused
 *     because it would match ".longrun-progress.md". A leading "**" is judged by its literal tail.
 */
export function validateOwnershipLayout(contract: Contract): string[] {
  const issues: string[] = [];
  for (const w of contract.workers) {
    for (const p of w.owns) issues.push(...patternIssues(w.id, p));
  }
  const workers = contract.workers;
  for (let i = 0; i < workers.length; i++) {
    for (let j = i + 1; j < workers.length; j++) {
      const a = workers[i] as Worker;
      const b = workers[j] as Worker;
      for (const pa of a.owns) {
        for (const pb of b.owns) {
          const issue = overlapIssue(a.id, pa, b.id, pb);
          if (issue) issues.push(issue);
        }
      }
    }
  }
  return issues;
}

function patternIssues(workerId: string, p: string): string[] {
  const at = `worker "${workerId}" pattern ${JSON.stringify(p)}`;
  if (p.length === 0) return [`${at} is empty`];
  if (p.startsWith("/")) return [`${at} is absolute; patterns are relative to the repo root`];
  if (p.includes("\\")) return [`${at} contains a backslash; use forward slashes`];
  if (p.includes("\0")) return [`${at} contains a NUL character`];
  const segments = p.split("/");
  if (p.endsWith("/")) return [`${at} ends with "/"; use "${p}**" to own everything inside`];
  if (segments.some((s) => s === "")) return [`${at} has an empty segment ("//")`];
  if (segments.some((s) => s === "." || s === "..")) return [`${at} contains a "." or ".." segment`];

  const issues: string[] = [];
  const first = segments[0] as string;
  if (first === "**") {
    const rest = segments.slice(1);
    if (rest.length === 0) issues.push(`${at} owns every path; list the directories the worker needs`);
    else if (rest.some((s) => s.includes("*") || s.includes("?"))) {
      issues.push(`${at} starts with "**" and is followed by a wildcard; a leading "**" must be followed by a specific file name, e.g. "**/package.json"`);
    }
  } else if (globTokens(first).every((t) => t.kind !== "lit")) {
    issues.push(`${at} starts with a segment that is only wildcards, so it could match anywhere in the repo; start it with a directory or file name`);
  }

  // A leading "**" is checked as if it matched no directories: "**/package.json" can technically
  // match ".git/package.json", but reserved paths are refused at commit time whatever the pattern
  // says, so only the literal tail matters here.
  const probe = first === "**" ? segments.slice(1).join("/") : p;
  for (const reserved of RESERVED_PATHS) {
    if (probe === "") break;
    const hit = globsIntersect(probe, reserved, { foldCase: true }) ?? globsIntersect(probe, `${reserved}/**`, { foldCase: true });
    if (hit !== null) {
      issues.push(`${at} could match reserved path ${JSON.stringify(hit)}; the harness owns ${reserved}`);
      return issues;
    }
  }
  // Literal segments only: "src/*" could match "src/CLAUDE.md" too, but that is refused when committed.
  const named = segments.find((s) => !/[*?]/.test(s) && RESERVED_SEGMENTS.includes(foldSegment(s)));
  if (named !== undefined) issues.push(`${at} names ${JSON.stringify(named)}, which no worker may own at any depth`);
  return issues;
}

/** The characters before the first wildcard, lower-cased. */
function literalPrefix(p: string): string {
  const cut = p.search(/[*?]/);
  // Lower-cased one character at a time, exactly as globsIntersect folds literals.
  return [...(cut === -1 ? p : p.slice(0, cut))].map((c) => c.toLowerCase()).join("");
}

function overlapIssue(aId: string, pa: string, bId: string, pb: string): string | null {
  if (pa === pb) return `workers "${aId}" and "${bId}" both own ${JSON.stringify(pa)}`;
  // Fast rejection: two patterns whose literal prefixes diverge can never match the same path,
  // except that a leading "**" has an empty prefix and is always examined in full.
  const xa = literalPrefix(pa);
  const xb = literalPrefix(pb);
  if (!xa.startsWith(xb) && !xb.startsWith(xa)) return null;
  const example = globsIntersect(pa, pb, { foldCase: true });
  if (example === null) return null;
  return `workers "${aId}" and "${bId}" overlap: ${JSON.stringify(pa)} and ${JSON.stringify(pb)} could both match ${JSON.stringify(example)}`;
}

/**
 * One path segment as a case-insensitive file system may see it: without the invisible code points
 * HFS+ ignores (so ".g\u200cit" is ".git" there), in NFC, lower-cased. Best effort, like foldName.
 */
function foldSegment(segment: string): string {
  return segment.replace(/\p{Default_Ignorable_Code_Point}/gu, "").normalize("NFC").toLowerCase();
}

/**
 * A path the harness must never accept, whoever owns it: inside a reserved top-level path, or with
 * a RESERVED_SEGMENTS segment anywhere. Compared after foldSegment because macOS and Windows file
 * systems ignore case and Unicode normalisation.
 */
function isReservedPath(path: string): boolean {
  const segments = path.split("/").map(foldSegment);
  const reserved = RESERVED_PATHS as readonly string[];
  if (reserved.includes(segments[0] as string)) return true;
  return segments.some((s) => RESERVED_SEGMENTS.includes(s));
}

/**
 * Git never reports these, but a path that is absolute or walks out of the tree is never owned,
 * whatever the patterns say ("src/**" would otherwise match "src/../x").
 */
function isUnsafePath(path: string): boolean {
  if (path.length === 0 || path.startsWith("/") || path.includes("\0")) return true;
  return path.split("/").some((s) => s === "" || s === "." || s === "..");
}

/** How a case-insensitive file system (macOS, Windows) compares names: Unicode NFC, then lower case. Best effort: lower-casing is not full Unicode case folding. */
function foldName(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

/** "a/b/c" -> ["a", "a/b"]: the directories a path sits in, outermost first. */
function directoryPrefixes(path: string): string[] {
  const segments = path.split("/");
  const out: string[] = [];
  for (let i = 1; i < segments.length; i++) out.push(segments.slice(0, i).join("/"));
  return out;
}

/**
 * Checks a worker's changes. Rejects: paths not matched by worker.owns ("unowned"); paths under
 * RESERVED_PATHS ("reserved"); any added or modified symlink, mode 120000 ("symlink"); any gitlink, mode
 * 160000 ("submodule"); and, given basePaths (every file path of the tree the changes start from), any
 * added path that, or any directory on the way to which, differs from an existing path outside the
 * worker's ownership, or from a directory holding one, only by case or Unicode normalisation
 * ("case_collision"): on a case-insensitive file system both name the same file or directory, so the
 * worker would be writing an unowned file or into an unowned directory. One violation per reason, listing every offending path.
 */
export function checkOwnership(worker: Worker, changes: ChangedPath[], at: { round: number; session: number }, basePaths?: readonly string[]): OwnershipViolation[] {
  const byReason: Record<OwnershipViolation["reason"], string[]> = { unowned: [], reserved: [], symlink: [], submodule: [], case_collision: [] };
  const add = (reason: OwnershipViolation["reason"], path: string) => {
    if (!byReason[reason].includes(path)) byReason[reason].push(path);
  };
  // Folded name -> existing paths outside the worker's ownership, and the directories that hold them,
  // built only when something was added.
  let unownedByFold: Map<string, Set<string>> | null = null;
  const collisions = (path: string): string[] => {
    if (basePaths === undefined) return [];
    if (unownedByFold === null) {
      const index = new Map<string, Set<string>>();
      const note = (p: string) => {
        const key = foldName(p);
        const seen = index.get(key) ?? new Set<string>();
        seen.add(p);
        index.set(key, seen);
      };
      for (const p of basePaths) {
        if (matchesAny(p, worker.owns)) continue;
        note(p);
        for (const dir of directoryPrefixes(p)) note(dir);
      }
      unownedByFold = index;
    }
    // The path itself and every directory on the way to it: adding ".husky/x" when the base has an
    // unowned ".Husky/pre-commit" writes into the unowned ".Husky" directory on macOS and Windows.
    const found: string[] = [];
    for (const candidate of [...directoryPrefixes(path), path]) {
      for (const p of unownedByFold.get(foldName(candidate)) ?? []) if (p !== candidate) found.push(p);
    }
    return found;
  };
  for (const c of changes) {
    // Paths are compared exactly as git reports them: no normalisation.
    if (isReservedPath(c.path)) add("reserved", c.path);
    else if (isUnsafePath(c.path) || !matchesAny(c.path, worker.owns)) add("unowned", c.path);
    else if (c.status === "A" && collisions(c.path).length > 0) add("case_collision", c.path);
    // Deleting a symlink or a gitlink is allowed (it removes the risk); adding, modifying or
    // changing a file into one is not, even inside owned paths. A gitlink turned into something
    // else is still a change to a submodule, so it is rejected too.
    if (c.status !== "D") {
      if (c.newMode === SYMLINK_MODE) add("symlink", c.path);
      if (c.newMode === GITLINK_MODE || c.oldMode === GITLINK_MODE) add("submodule", c.path);
    }
  }
  const reasons: OwnershipViolation["reason"][] = ["unowned", "reserved", "symlink", "submodule", "case_collision"];
  return reasons
    .filter((r) => byReason[r].length > 0)
    .map((reason) => ({ workerId: worker.id, round: at.round, session: at.session, paths: byReason[reason], reason }));
}
