// doctor-report.ts — the setup check (doctor.ts) as data: what is still missing before SCOPE can work.
import { runScript } from "../lib/run-script.ts";

const TIMEOUT_MS = 10_000;

export async function readDoctorReport() {
  const run = await runScript("src/cli/doctor.ts", ["--json"], { timeoutMs: TIMEOUT_MS });
  const lastLine = run.stdout.trim().split("\n").pop();
  if (!lastLine?.startsWith("{")) throw new Error(`doctor.ts exited ${run.exitCode}: ${run.stderr.trim()}`);
  const report = JSON.parse(lastLine) as { onboardingNeeded?: boolean; missing?: string[]; warnings?: string[] };
  return { available: true, onboardingNeeded: !!report.onboardingNeeded, missing: report.missing ?? [], warnings: report.warnings ?? [] };
}
