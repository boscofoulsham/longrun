import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Check } from "../../src/contract/schema.ts";
import { runCheck } from "../../src/core/checks.ts";

const check = (run: string, timeout_ms = 10_000, id = "c"): Check => ({ id, description: "d", run, deliverables: ["d"], timeout_ms });

/** True when no live process has this pid (a zombie waiting to be reaped counts as dead). */
function isDead(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // Field 3, after the parenthesised command name, is the state.
    return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
  } catch {
    if (existsSync("/proc/self")) return true;
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  }
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "longrun-checks-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("runCheck", () => {
  it("passes on exit 0, runs in cwd and captures combined output", async () => {
    const r = await runCheck(check("pwd; echo out; echo err >&2; test \"$CI\" = 1"), dir);
    expect(r).toMatchObject({ checkId: "c", exitCode: 0, passed: true, timedOut: false });
    expect(r.outputTail).toContain("longrun-checks-");
    expect(r.outputTail).toContain("out");
    expect(r.outputTail).toContain("err");
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("fails on a non-zero exit and keeps the exit code", async () => {
    const r = await runCheck(check("echo nope; exit 3"), dir);
    expect(r).toMatchObject({ exitCode: 3, passed: false, timedOut: false });
    expect(r.command).toBe("echo nope; exit 3");
  });

  it("keeps only the last 4,000 characters of output", async () => {
    const r = await runCheck(check("i=0; while [ $i -lt 2000 ]; do printf 'abcdefghij'; i=$((i+1)); done; printf END"), dir);
    expect(r.outputTail).toHaveLength(4000);
    expect(r.outputTail.endsWith("END")).toBe(true);
  });

  it("kills the whole process group on timeout and returns promptly", async () => {
    const started = Date.now();
    const r = await runCheck(check("sh -c 'sleep 30 & echo bg=$!; sleep 30'", 300), dir);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(5000);
    expect(r).toMatchObject({ passed: false, timedOut: true, exitCode: null });
    expect(r.outputTail).toContain("timed out after 300 ms");
    const pid = Number(/bg=(\d+)/.exec(r.outputTail)?.[1]);
    expect(pid).toBeGreaterThan(0);
    // Give the kernel a moment to deliver SIGKILL, then confirm the background sleep is gone.
    await new Promise((res) => setTimeout(res, 200));
    expect(isDead(pid)).toBe(true);
  });

  it("does not wait for background processes left behind by a finished check, and kills them", async () => {
    const started = Date.now();
    const r = await runCheck(check("sleep 30 & echo bg=$!; echo done"), dir);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(r).toMatchObject({ passed: true, exitCode: 0, timedOut: false });
    const pid = Number(/bg=(\d+)/.exec(r.outputTail)?.[1]);
    await new Promise((res) => setTimeout(res, 200));
    expect(isDead(pid)).toBe(true);
  });

  describe("environment", () => {
    // What security review round 2 planted: names the old secret-name denylist let through.
    const planted: Record<string, string> = {
      ANTHROPIC_API_KEY: "sk-ant-planted-1",
      GITHUB_TOKEN: "ghp_planted4",
      DATABASE_URL: "postgres://admin:hunter2-planted@db.internal/prod",
      STRIPE_APIKEY: "sk_live_planted_stripe_0001",
      SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/T000/B000/planted-webhook",
      GITHUB_PAT: "planted-github-pat-value",
      NPM_AUTH: "planted-npm-auth-value",
      AWS_ACCESS_KEY_ID: "AKIAPLANTEDEXAMPLE01",
      MY_SECRETS: "planted-my-secrets-value",
      SSH_AUTH_SOCK: "/tmp/planted-ssh-agent.sock",
      LONGRUN_TEST_OPT_IN: "opted-in-value-123",
    };
    beforeEach(() => {
      for (const [k, v] of Object.entries(planted)) process.env[k] = v;
    });
    afterEach(() => {
      for (const k of Object.keys(planted)) delete process.env[k];
    });

    it("passes only the allowlist and CI=1: no secret, SSH agent or unknown variable reaches the check", async () => {
      // The full environment goes to a file: it can be longer than the 4,000-character output tail.
      const r = await runCheck(check("env > env.txt"), dir);
      expect(r.passed).toBe(true);
      const env = readFileSync(join(dir, "env.txt"), "utf8");
      for (const [k, v] of Object.entries(planted)) {
        expect(env).not.toContain(v);
        expect(env).not.toContain(`${k}=`);
      }
      expect(env).toMatch(/^CI=1$/m);
      expect(env).toMatch(/^PATH=/m);
    });

    it("passes the variables the contract names in check_env, as they are", async () => {
      const r = await runCheck(check("env > env.txt"), dir, { env: ["LONGRUN_TEST_OPT_IN", "SSH_AUTH_SOCK"] });
      expect(r.passed).toBe(true);
      const env = readFileSync(join(dir, "env.txt"), "utf8");
      expect(env).toContain("LONGRUN_TEST_OPT_IN=opted-in-value-123");
      expect(env).toContain("SSH_AUTH_SOCK=/tmp/planted-ssh-agent.sock");
      expect(env).not.toContain("DATABASE_URL=");
    });

    it("scrubs credentials and check_env values from the output it keeps", async () => {
      const r = await runCheck(check('echo "key AKIAPLANTEDEXAMPLE01 tok ghp_abcdefghijklmnop opt $LONGRUN_TEST_OPT_IN"'), dir, { env: ["LONGRUN_TEST_OPT_IN"] });
      expect(r.outputTail).toBe("key [redacted] tok [redacted] opt [redacted LONGRUN_TEST_OPT_IN]\n");
    });

    it("passes LC_* through and overrides CI", async () => {
      const ci = process.env.CI;
      process.env.LC_LONGRUN_TEST = "C";
      process.env.CI = "0";
      try {
        const r = await runCheck(check('test "$LC_LONGRUN_TEST" = C && test "$CI" = 1'), dir);
        expect(r.passed).toBe(true);
      } finally {
        delete process.env.LC_LONGRUN_TEST;
        if (ci === undefined) delete process.env.CI;
        else process.env.CI = ci;
      }
    });
  });

  it("never rejects when the check cannot start", async () => {
    const r = await runCheck(check("true"), join(dir, "does-not-exist"));
    expect(r).toMatchObject({ passed: false, exitCode: null, timedOut: false });
    expect(r.outputTail).toMatch(/\[longrun\] check could not run: .*ENOENT/);
  });

  it("kills the process group when aborted", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const started = Date.now();
    const r = await runCheck(check("sleep 30", 60_000), dir, { signal: controller.signal });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(r).toMatchObject({ passed: false, timedOut: false });
    expect(r.outputTail).toContain("aborted");
  });

  it("does not start a check when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const marker = join(dir, "ran");
    const r = await runCheck(check(`touch '${marker}'`), dir, { signal: controller.signal });
    expect(r.passed).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("round 3, L1: output is scrubbed while it streams", () => {
  it("redacts a check_env value that the old in-flight trim cut in half", async () => {
    const value = "s3cr3t-value-0123456789abcdefghijklmnopqrstuvwxyz";
    process.env.LONGRUN_TEST_SPLIT_VALUE = value;
    try {
      // The review's repro: padding puts the value across the 16,000-character point where the old code
      // trimmed the raw output to its last 4,000 characters before scrubbing.
      const script = `const v=process.env.LONGRUN_TEST_SPLIT_VALUE; const pad=16010-4000-20; process.stdout.write("A".repeat(pad)+v+"B".repeat(16010-pad-v.length)); console.log(" key sk-ant-api03-"+"Z".repeat(40));`;
      const r = await runCheck(check(`node -e '${script}'`), dir, { env: ["LONGRUN_TEST_SPLIT_VALUE"] });
      expect(r.passed).toBe(true);
      for (let i = 0; i + 8 <= value.length; i += 4) expect(r.outputTail).not.toContain(value.slice(i, i + 8));
      expect(r.outputTail).toContain("key [redacted]");
      expect(r.outputTail.length).toBeLessThanOrEqual(4000);
    } finally {
      delete process.env.LONGRUN_TEST_SPLIT_VALUE;
    }
  });

  it("catches credentials split across many small writes and keeps only the tail", async () => {
    const key = `ghp_${"q".repeat(36)}`;
    // One character per write, so every credential arrives in pieces, then a lot more output.
    const script = `const k=${JSON.stringify(key)}; let i=0; const t=setInterval(()=>{ if(i<k.length){process.stdout.write(k[i++]);} else { clearInterval(t); process.stdout.write("\\n" + "x".repeat(3000) + " ${key}\\n"); } }, 1);`;
    const r = await runCheck(check(`node -e '${script}'`), dir);
    expect(r.outputTail).not.toContain("ghp_qqqq");
    expect(r.outputTail).toContain("[redacted]");
  });

  it("is best effort: an encoded value passes", async () => {
    process.env.LONGRUN_TEST_B64 = "plain-value-0123456789";
    try {
      const r = await runCheck(check(`node -e 'console.log(Buffer.from(process.env.LONGRUN_TEST_B64).toString("base64"))'`), dir, { env: ["LONGRUN_TEST_B64"] });
      expect(Buffer.from(r.outputTail.trim(), "base64").toString()).toBe("plain-value-0123456789");
    } finally {
      delete process.env.LONGRUN_TEST_B64;
    }
  });
});

describe("round 7, L1: proxy credentials and URL userinfo are scrubbed from check output", () => {
  const PROXY_VARS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];
  let saved: (string | undefined)[];
  beforeEach(() => {
    saved = PROXY_VARS.map((n) => process.env[n]);
    for (const n of PROXY_VARS) delete process.env[n];
  });
  afterEach(() => {
    PROXY_VARS.forEach((n, i) => {
      const v = saved[i];
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    });
  });

  it("redacts the reviewer's repro: a proxy URL with a password echoed by a failing check", async () => {
    process.env.HTTPS_PROXY = "http://alice:Pr0xyPassw0rd-sec7@proxy.example:3128";
    const r = await runCheck(check("echo proxy=$HTTPS_PROXY; exit 1"), dir);
    expect(r.passed).toBe(false);
    expect(r.outputTail).toBe("proxy=[redacted HTTPS_PROXY]\n");
  });

  it("redacts the password alone, raw and percent-decoded, and the lower-case variables", async () => {
    process.env.http_proxy = "http://bob:s%40fe-pass-word@proxy.example:8080";
    const r = await runCheck(check('echo "raw s%40fe-pass-word decoded s@fe-pass-word"'), dir);
    expect(r.outputTail).toBe("raw [redacted http_proxy password] decoded [redacted http_proxy password]\n");
  });

  it("strips user:pass@ from any URL in the output, even one from no variable", async () => {
    const r = await runCheck(
      check('echo "db postgres://admin:hunter2@db.internal/prod git https://x-token@github.com/o/r.git plain https://example.com/a@b ok"'),
      dir,
    );
    expect(r.outputTail).toBe("db postgres://[redacted]@db.internal/prod git https://[redacted]@github.com/o/r.git plain https://example.com/a@b ok\n");
    expect(r.outputTail).not.toContain("hunter2");
  });

  it("strips userinfo split across many small writes", async () => {
    const url = "http://carol:pw@proxy.example:3128";
    const script = `const u=${JSON.stringify(url)}; let i=0; const t=setInterval(()=>{ if(i<u.length){process.stdout.write(u[i++]);} else { clearInterval(t); process.stdout.write("\\n" + "x".repeat(2000) + "\\n"); } }, 1);`;
    const r = await runCheck(check(`node -e '${script}'`), dir);
    expect(r.outputTail).toContain("http://[redacted]@proxy.example:3128");
    expect(r.outputTail).not.toContain("carol");
  });

  it("redacts the longest value first, so one check_env value inside another leaves no fragment", async () => {
    process.env.LONGRUN_TEST_SHORT = "inner-value-1234";
    process.env.LONGRUN_TEST_LONG = "prefix-inner-value-1234-suffix-abcdef";
    try {
      const r = await runCheck(check('echo "$LONGRUN_TEST_LONG"'), dir, { env: ["LONGRUN_TEST_SHORT", "LONGRUN_TEST_LONG"] });
      expect(r.outputTail).toBe("[redacted LONGRUN_TEST_LONG]\n");
    } finally {
      delete process.env.LONGRUN_TEST_SHORT;
      delete process.env.LONGRUN_TEST_LONG;
    }
  });
});
