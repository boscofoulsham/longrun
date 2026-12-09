import { afterEach, describe, expect, it } from "vitest";
import { interruptOnSignals } from "../../src/cli/common.ts";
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

  it("SIGTERM alone aborts too", () => {
    const controller = new AbortController();
    removers.push(interruptOnSignals(controller, new Output(makeIo().io), () => {}));
    process.emit("SIGTERM", "SIGTERM");
    expect(controller.signal.aborted).toBe(true);
  });
});
