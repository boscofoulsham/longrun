import { afterEach, describe, expect, it } from "vitest";
import { interruptOnSignals, reportError } from "../../src/cli/common.ts";
import { Output } from "../../src/cli/output.ts";
import { makeIo } from "./helpers.ts";

describe("interruptOnSignals", () => {
  const removers: Array<() => void> = [];
  afterEach(() => {
    for (const r of removers.splice(0)) r();
  });

  it("aborts on the first SIGINT, exits with 130 on the second, and removes its handlers", () => {
    const c = makeIo();
    const controller = new AbortController();
    const exits: number[] = [];
    const before = process.listenerCount("SIGINT");
    const beforeTerm = process.listenerCount("SIGTERM");
    const remove = interruptOnSignals(controller, new Output(c.io), (code) => exits.push(code));
    removers.push(remove);
    expect(process.listenerCount("SIGINT")).toBe(before + 1);
    process.emit("SIGINT", "SIGINT");
    expect(controller.signal.aborted).toBe(true);
    expect(exits).toEqual([]);
    expect(c.stderr()).toMatch(/SIGINT: stopping once the running sessions and checks end/);
    process.emit("SIGTERM", "SIGTERM");
    expect(exits).toEqual([130]);
    remove();
    expect(process.listenerCount("SIGINT")).toBe(before);
    expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
  });

  it("handles SIGHUP (the terminal closed) like SIGINT, even when the warning cannot be written", () => {
    const controller = new AbortController();
    const exits: number[] = [];
    const before = process.listenerCount("SIGHUP");
    const broken = new Output(makeIo().io);
    broken.warn = () => {
      throw new Error("EIO: the terminal is gone");
    };
    const remove = interruptOnSignals(controller, broken, (code) => exits.push(code));
    removers.push(remove);
    expect(process.listenerCount("SIGHUP")).toBe(before + 1);
    process.emit("SIGHUP", "SIGHUP");
    expect(controller.signal.aborted).toBe(true);
    process.emit("SIGHUP", "SIGHUP");
    expect(exits).toEqual([130]);
    remove();
    expect(process.listenerCount("SIGHUP")).toBe(before);
  });

  it("SIGTERM alone aborts too", () => {
    const controller = new AbortController();
    removers.push(interruptOnSignals(controller, new Output(makeIo().io), () => {}));
    process.emit("SIGTERM", "SIGTERM");
    expect(controller.signal.aborted).toBe(true);
  });
});

describe("reportError for agent backend failures", () => {
  it("points at the backend, not the contract", () => {
    for (const [code, hint] of [
      ["cli_missing", /Is the claude CLI installed and logged in\? Try: claude -p 'ok'/],
      ["timeout", /Is the claude CLI installed and logged in\?/],
      ["auth", /ANTHROPIC_API_KEY/],
      ["error_max_budget_usd", /spend cap/],
    ] as const) {
      const c = makeIo();
      const err = Object.assign(new Error(`the planner session failed and was not retried (${code})`), { name: "BackendFailureError", code });
      expect(reportError(err, new Output(c.io), c.io)).toBe(1);
      expect(c.stderr()).toMatch(hint);
      expect(c.stderr()).not.toContain("Fix the contract");
    }
  });
});
