// Process groups of agent sessions that are still running, so that they can be killed when longrun
// exits. SIGKILL of longrun cannot run this: sessions then keep running (see SECURITY.md).
const groups = new Set<number>();

export function trackGroup(pid: number): void {
  groups.add(pid);
}

export function untrackGroup(pid: number): void {
  groups.delete(pid);
}

export function killAllGroups(): void {
  for (const pid of groups) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // The group is already gone.
    }
  }
  groups.clear();
}
