// Detached process groups the harness starts (acceptance checks here, agent sessions in the backends).
// Each runs in its own group so a timeout or abort can kill everything it started. The same detachment
// means a group outlives longrun when longrun dies, so every live group is recorded here and killed when
// the process exits, whether it ends normally, calls process.exit or dies of an uncaught exception.
// SIGKILL of longrun runs no handler at all: its groups keep running (DESIGN.md section 3.8).

const groups = new Set<number>();
let hooked = false;

/** Records a detached process group (by its leader's pid) to kill if longrun exits while it runs. */
export function trackGroup(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  groups.add(pid);
  if (!hooked) {
    hooked = true;
    process.on("exit", killAllGroups);
  }
}

/** Forgets a group once it has ended and been reaped. */
export function untrackGroup(pid: number): void {
  groups.delete(pid);
}

/** Sends SIGKILL to every tracked group and forgets them. Synchronous, so it is safe in an 'exit' handler. */
export function killAllGroups(): void {
  for (const pid of groups) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // ESRCH: the group is already gone.
    }
  }
  groups.clear();
}

/** The groups currently tracked, for tests. */
export function trackedGroups(): number[] {
  return [...groups];
}
