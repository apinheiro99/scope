/** AI search runs Codex read-only; a version without those flags is refused, never run with fewer. */
import fs from "node:fs";
import { spawnHeadlessCli } from "../spawn-cli.mjs";

type CodexCapabilityCacheEntry = {
  mtimeMs: number;
  size: number;
  probe: Promise<boolean>;
};

const codexCapabilityCache = new Map<string, CodexCapabilityCacheEntry>();

function readCodexHelp(binPath: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;

    const finish = (output: string) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      resolve(output);
    };

    const appendBounded = (current: string, chunk: Buffer) =>
      (current + chunk.toString()).slice(-64_000);

    const child = spawnHeadlessCli(binPath, args, {
      env: { ...process.env, NO_COLOR: "1" },
    });

    child.stdout.on("data", (chunk: Buffer) => {
      stdout = appendBounded(stdout, chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr = appendBounded(stderr, chunk);
    });

    child.on("error", () => finish(""));
    child.on("close", () => finish(`${stdout}
${stderr}`));

    timeout = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        /* best-effort capability-probe cleanup */
      }
      finish("");
    }, 5_000);
  });
}

export function supportsSafeCodexExec(binPath: string): Promise<boolean> {
  let mtimeMs: number;
  let size: number;

  try {
    ({ mtimeMs, size } = fs.statSync(binPath));
  } catch {
    return Promise.resolve(false);
  }

  const cached = codexCapabilityCache.get(binPath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached.probe;
  }

  let entry: CodexCapabilityCacheEntry;
  const probe = Promise.all([
    readCodexHelp(binPath, ["--help"]),
    readCodexHelp(binPath, ["exec", "--help"]),
  ])
    // Deliberately fail closed: help/flag drift means "unsupported", never a
    // weaker Codex invocation that could bypass the required safety contract.
    .then(([globalHelp, execHelp]) =>
      globalHelp.includes("--ask-for-approval") &&
      globalHelp.includes("--search") &&
      execHelp.includes("--sandbox") &&
      execHelp.includes("read-only") &&
      execHelp.includes("--strict-config") &&
      execHelp.includes("--ignore-user-config") &&
      execHelp.includes("--ephemeral") &&
      execHelp.includes("--skip-git-repo-check") &&
      execHelp.includes("--output-last-message"),
    )
    .catch(() => false)
    .then((supported) => {
      // Only successes stay cached. A transient/negative probe retries next time,
      // but must not delete a newer entry installed after the binary changed.
      if (!supported && codexCapabilityCache.get(binPath) === entry) {
        codexCapabilityCache.delete(binPath);
      }
      return supported;
    });

  // Concurrent cold requests share the same in-flight probe. mtime+size makes a
  // Codex upgrade at the same path invalidate a previously successful result.
  entry = { mtimeMs, size, probe };
  codexCapabilityCache.set(binPath, entry);
  return probe;
}
