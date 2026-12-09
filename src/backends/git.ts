// A small hardened git runner for the recorder and replay backends. It applies the same protections as
// the core's runner (src/core/git.ts) without importing it: hooks and fsmonitor off, no attributes
// file, filters from config disabled, and an environment with an allowlisted environment and no repository redirects.
import { execFile } from "node:child_process";

export interface GitRun {
  stdout: string;
  stderr: string;
  /** Exit code, or null when git could not start or was killed. */
  code: number | null;
}

const BASE_CONFIG = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "core.quotePath=false",
  // git reads a commit's root tree from the commit-graph without checking it, so a forged graph can
  // make a diff see a different tree from the real one. Ignore the graph and the multi-pack-index.
  "-c",
  "core.commitGraph=false",
  "-c",
  "core.multiPackIndex=false",
];

// An allowlist, so a new secret variable cannot be forgotten: git finds itself and the user's identity
// (PATH, HOME), keeps locale and time zone, and reaches remotes through proxies and custom CAs.
// Everything else (tokens, SSH_AUTH_SOCK, DATABASE_URL, KUBECONFIG, GIT_DIR-style redirects) is dropped,
// so a filter or hook that somehow ran would see none of it. Same set as the core's check environment.
const KEEP = new Set([
  "PATH",
  "HOME",
  "LANG",
  "TZ",
  "TMPDIR",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "GIT_SSL_CAINFO",
  "GIT_SSL_CAPATH",
]);

export function hardenedGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && (KEEP.has(name) || name.startsWith("LC_"))) env[name] = value;
  }
  env["GIT_TERMINAL_PROMPT"] = "0";
  // Same as src/core/git.ts: refs/replace must never change what an object id reads as.
  env["GIT_NO_REPLACE_OBJECTS"] = "1";
  // Output is parsed (config names, status); a fixed locale keeps it stable whatever LC_* was passed.
  env["LC_ALL"] = "C";
  return env;
}

const MAX_BUFFER = 256 * 1024 * 1024;
const TIMEOUT_MS = 10 * 60_000;

function exec(cwd: string, args: string[], input?: string, extraEnv?: Record<string, string>): Promise<GitRun> {
  return new Promise((resolve) => {
    const child = execFile(
      "git",
      args,
      { cwd, env: { ...hardenedGitEnv(), ...extraEnv }, timeout: TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: MAX_BUFFER, encoding: "utf8", windowsHide: true },
      (err, stdout, stderr) => {
        if (!err) return resolve({ stdout, stderr, code: 0 });
        const code = (err as { code?: unknown }).code;
        resolve({ stdout, stderr: stderr || err.message, code: typeof code === "number" ? code : null });
      },
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input ?? "");
  });
}

/** Names of clean/smudge/process filters defined in the repository or user config. Reading config runs nothing. */
async function filterNames(cwd: string, repo: string[]): Promise<string[]> {
  const r = await exec(cwd, [...BASE_CONFIG, ...repo, "config", "--name-only", "--get-regexp", "^filter\\."]);
  const names = new Set<string>();
  for (const key of r.stdout.split("\n")) {
    const m = /^filter\.(.+)\.(clean|smudge|process|required)$/i.exec(key.trim());
    if (m?.[1]) names.add(m[1]);
  }
  return [...names];
}

/**
 * Runs git with the hardening above. Configured filters (which a repository can define in its own
 * config and select through .gitattributes) are blanked first: an empty clean or smudge command is a
 * no-op in git. Never throws; a non-zero exit is reported in `code`.
 *
 * `repo` holds the repository-selection arguments (`--git-dir`, `--work-tree`). They are applied to the
 * filter listing and to the command alike, so the config that is read is the config of the repository
 * the command runs in, never that of a `.git` file the worker may have replaced in `cwd`.
 */
export async function runGit(cwd: string, args: string[], input?: string, extraEnv?: Record<string, string>, repo: string[] = []): Promise<GitRun> {
  const flags = [...BASE_CONFIG];
  for (const name of await filterNames(cwd, repo)) {
    for (const key of ["clean", "smudge", "process"]) flags.push("-c", `filter.${name}.${key}=`);
    flags.push("-c", `filter.${name}.required=false`);
  }
  return exec(cwd, [...flags, ...repo, ...args], input, extraEnv);
}

/** Like runGit, but returns stdout and throws on a non-zero exit. */
export async function runGitChecked(cwd: string, args: string[], extraEnv?: Record<string, string>, repo: string[] = []): Promise<string> {
  const r = await runGit(cwd, args, undefined, extraEnv, repo);
  if (r.code !== 0) throw new Error(`git ${args[0] ?? ""} failed (${r.code ?? "no exit code"}): ${r.stderr.trim().slice(0, 500)}`);
  return r.stdout;
}
