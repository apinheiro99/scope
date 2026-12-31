// routes/system-settings.ts — system settings shared by Config: the logging policy (read-only here) and the onboarding observability block.
// SCOPE has no timezone setting (Taiga SCOPE Task #879): server/container time is authoritative and nothing here reads or writes a zone.
import { readRuntimeSettingRowsAsync, upsertRuntimeSettingRowsAsync } from "../../../lib/runtime-settings-store.ts";
import type { FastifyInstance } from "fastify";
import { readFence } from "../../maintenance/state.ts";
import { LOGGING_POLICY_KEYS, parseLoggingPolicy } from "../../logger.ts";
import { type OnboardingObservabilitySettings, readOnboardingObservabilitySettings, resolveOnboardingObservabilityPatchAsync, setOnboardingObservabilitySettingsAsync } from "../../../lib/onboarding-observability-settings.ts";
import { getDriver } from "../db.ts";

async function snapshot() {
  const db = getDriver();
  const [rows, onboardingObservability] = await Promise.all([
    readRuntimeSettingRowsAsync(db, LOGGING_POLICY_KEYS),
    readOnboardingObservabilitySettings(db),
  ]);
  return { logging: parseLoggingPolicy(rows), onboardingObservability };
}

export async function systemSettingsRoutes(app: FastifyInstance) {
  app.get("/system/settings", async () => ({ status: "ok", data: await snapshot() }));

  app.patch<{ Body: { onboardingObservability?: unknown; logging?: { retentionDays?: unknown } } }>("/system/settings", async (req, reply) => {
    const obs = req.body?.onboardingObservability;
    const logging = req.body?.logging;
    if (obs === undefined && logging === undefined) {
      reply.code(400);
      return { status: "error", reason: "onboardingObservability or logging is required" };
    }
    let resolved: Awaited<ReturnType<typeof resolveOnboardingObservabilityPatchAsync>> | null = null;
    if (obs !== undefined) {
      resolved = await resolveOnboardingObservabilityPatchAsync(getDriver(), obs);
      if (!resolved.ok) { reply.code(400); return { status: "error", reason: resolved.reason }; }
    }
    let logRetention: number | null = null;
    if (logging !== undefined) {
      const n = Number(logging.retentionDays);
      if (!Number.isInteger(n) || n < 1 || n > 365) { reply.code(400); return { status: "error", reason: "logging.retentionDays must be an integer from 1 to 365" }; }
      logRetention = n;
    }
    if (readFence().active) {
      reply.code(423);
      return { status: "error", reason: "database maintenance (backup or restore) is in progress; try again when it finishes" };
    }
    if (resolved?.ok) {
      const obsBlock: OnboardingObservabilitySettings = resolved.block;
      await setOnboardingObservabilitySettingsAsync(getDriver(), obsBlock, { writeStarvation: resolved.writeStarvation });
    }
    if (logRetention !== null) await upsertRuntimeSettingRowsAsync(getDriver(), { log_retention_days: String(logRetention) }, new Date().toISOString());
    return { status: "ok", data: await snapshot() };
  });
}
