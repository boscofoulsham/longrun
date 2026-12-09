import { spawn } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { killAllGroups, trackGroup, trackedGroups, untrackGroup } from "../../src/core/children.ts";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(() => killAllGroups());

describe("children: detached process groups", () => {
  it("tracks, untracks and kills every group, the process 'exit' handler included", async () => {
    const child = spawn("sh", ["-c", "sleep 30 & sleep 30"], { detached: true, stdio: "ignore" });
    const pid = child.pid as number;
    const exited = new Promise((r) => child.on("exit", r));
    trackGroup(pid);
    trackGroup(-5);
    expect(trackedGroups()).toEqual([pid]);
    expect(process.listeners("exit")).toContain(killAllGroups);
    untrackGroup(pid);
    expect(trackedGroups()).toEqual([]);
    trackGroup(pid);
    killAllGroups();
    await exited;
    expect(trackedGroups()).toEqual([]);
    expect(alive(pid)).toBe(false);
    // A group that is already gone is ignored.
    trackGroup(pid);
    expect(() => killAllGroups()).not.toThrow();
  });
});
