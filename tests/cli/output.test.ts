import { describe, expect, it } from "vitest";
import { colourEnabled, formatElapsed, formatDuration, formatTokens, oneLine, Output, sanitise } from "../../src/cli/output.ts";
import { makeIo } from "./helpers.ts";

describe("formatElapsed", () => {
  it("uses mm:ss and adds hours only when needed", () => {
    expect(formatElapsed(0)).toBe("00:00");
    expect(formatElapsed(134_000)).toBe("02:14");
    expect(formatElapsed(3_725_000)).toBe("1:02:05");
    expect(formatElapsed(-5)).toBe("00:00");
  });
});

describe("formatDuration", () => {
  it("is short and readable", () => {
    expect(formatDuration(4_000)).toBe("4s");
    expect(formatDuration(134_000)).toBe("2m 14s");
    expect(formatDuration(3_900_000)).toBe("1h 5m");
  });
});

describe("colour", () => {
  it("is on only for a TTY with NO_COLOR unset", () => {
    expect(colourEnabled({ stdoutIsTTY: true, env: {} })).toBe(true);
    expect(colourEnabled({ stdoutIsTTY: false, env: {} })).toBe(false);
    expect(colourEnabled({ stdoutIsTTY: true, env: { NO_COLOR: "1" } })).toBe(false);
  });

  it("emits no escape codes when off", () => {
    const c = makeIo({ tty: false });
    const out = new Output(c.io);
    out.line(out.style("red", "x"));
    out.error("bad", "try this");
    expect(c.stdout() + c.stderr()).not.toContain("\u001b");
  });

  it("emits escape codes when on", () => {
    const c = makeIo({ tty: true });
    new Output(c.io).line(new Output(c.io).style("green", "ok"));
    expect(c.stdout()).toContain("\u001b[32m");
  });
});

describe("progress lines", () => {
  it("are prefixed with the elapsed time", () => {
    let now = 0;
    const c = makeIo({ now: () => now });
    const out = new Output(c.io);
    now = 134_000;
    out.progress("worker:parser r1 s1 done (12.4k in, 2.1k out, $0.05)");
    expect(c.stdout()).toBe("[02:14] worker:parser r1 s1 done (12.4k in, 2.1k out, $0.05)\n");
  });

  it("replace the orchestrator's own wall-clock stamp", () => {
    const c = makeIo({ now: () => 0 });
    new Output(c.io).progress("12:03:45 round 1: checks greeting pass");
    expect(c.stdout()).toBe("[00:00] round 1: checks greeting pass\n");
  });

  it("strip terminal control sequences from untrusted text", () => {
    const c = makeIo();
    new Output(c.io).progress("evil \u001b[31mred\u001b[0m \u001b]0;title\u0007 text\r");
    expect(c.stdout()).not.toContain("\u001b");
    expect(c.stdout()).not.toContain("\u0007");
  });
});

describe("errors", () => {
  it("print one line and a hint", () => {
    const c = makeIo();
    new Output(c.io).error("something broke", "do this");
    expect(c.stderr()).toBe("error: something broke\nhint: do this\n");
  });
});

describe("sanitise and oneLine", () => {
  it("removes control characters and collapses whitespace", () => {
    expect(sanitise("a\u001b[1mb\u0000c")).toBe("abc");
    expect(oneLine("a\n\n  b\tc", 50)).toBe("a b c");
    expect(oneLine("x".repeat(200), 10)).toHaveLength(10);
  });
});

describe("formatTokens", () => {
  it("abbreviates thousands and millions", () => {
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(12_400)).toBe("12.4k");
    expect(formatTokens(5_000_000)).toBe("5.0M");
  });
});
