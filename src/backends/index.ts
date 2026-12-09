// Builds a backend from a spec: the one place the CLI flags turn into backend objects.
import type { AgentBackend } from "./types.ts";
import { BackendError } from "./types.ts";
import { createCliBackend } from "./cli.ts";
import { createRelayBackend } from "./relay.ts";
import { createReplayBackend } from "./replay.ts";
import { withRecorder } from "./recorder.ts";
import type { RecorderMeta } from "./recorder.ts";
import { createScriptedBackend, loadScript } from "./scripted.ts";
import { createSdkBackend } from "./sdk.ts";

export interface BackendSpec {
  name: "sdk" | "cli" | "replay" | "scripted" | "relay";
  recording?: string;
  /** Directory for relay request and result files (--backend relay). */
  relayDir?: string;
  /** Who answers relay requests, recorded as the model (e.g. "claude-sonnet-5-5 (Claude Code subagent)"). */
  relayLabel?: string;
  script?: string;
  record?: string;
  recordMeta?: RecorderMeta;
  claudePath?: string;
  mcpConfig?: string;
}

export async function createBackend(spec: BackendSpec): Promise<AgentBackend & { finish(): Promise<void> }> {
  let base: AgentBackend;
  switch (spec.name) {
    case "sdk":
      base = createSdkBackend();
      break;
    case "cli":
      base = createCliBackend({
        ...(spec.claudePath !== undefined ? { claudePath: spec.claudePath } : {}),
        ...(spec.mcpConfig !== undefined ? { mcpConfig: spec.mcpConfig } : {}),
      });
      break;
    case "replay":
      if (!spec.recording) throw new BackendError("bad_spec", "The replay backend needs a recording directory");
      base = createReplayBackend(spec.recording);
      break;
    case "scripted":
      if (!spec.script) throw new BackendError("bad_spec", "The scripted backend needs a script file");
      base = createScriptedBackend(await loadScript(spec.script));
      break;
    case "relay":
      if (!spec.relayDir) throw new BackendError("bad_spec", "The relay backend needs a relay directory");
      base = createRelayBackend({ dir: spec.relayDir, ...(spec.relayLabel ? { label: spec.relayLabel } : {}) });
      break;
    default:
      throw new BackendError("bad_spec", `Unknown backend "${String((spec as { name: unknown }).name)}"`);
  }
  if (spec.record) {
    if (!spec.recordMeta) throw new BackendError("bad_spec", "Recording needs recordMeta (name, source, model, goal, longrunVersion)");
    return withRecorder(base, spec.record, spec.recordMeta);
  }
  return { name: base.name, provider: base.provider, run: (req) => base.run(req), finish: () => Promise.resolve() };
}
