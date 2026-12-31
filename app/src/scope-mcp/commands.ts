// commands.ts — the MCP tools that change SCOPE. Each one sends ONE request to an existing SCOPE API action and returns its answer:
// validation, idempotency, protected history and the maintenance fence stay in the API.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { FOLLOWUP_CHANNELS } from "../followup/log.ts";
import { CADENCE_KEYS } from "../profile/store.ts";
import type { ScopeApiClient, WriteMethod } from "./api-client.ts";
import { TUNNEL_AGENT } from "../ai-queue/queue.ts";
import { SCHEDULER_NAMES, toToolResult } from "./tools.ts";

const REQUESTED_BY = "scope-mcp";

/** Repeating the call with the same arguments changes nothing more. */
const IDEMPOTENT: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
/** Each call starts new work. */
const ADDITIVE: ToolAnnotations = { ...IDEMPOTENT, idempotentHint: false };
/** Removes data or halts the system: clients should ask the person first. */
const DESTRUCTIVE: ToolAnnotations = { ...IDEMPOTENT, destructiveHint: true };

/** `echo` replaces the body repeated in the result, for a body the agent has no use reading back. */
type Request = { method: WriteMethod; path: string; body?: Record<string, unknown>; echo?: Record<string, unknown> };
type Command<S extends z.ZodRawShape> = {
  title: string;
  description: string;
  inputSchema: S;
  annotations: ToolAnnotations;
  request: (args: z.infer<z.ZodObject<S>>) => Request;
};

const lane = z.string().min(1).max(200).describe("Exact lane name, as listed by scope_onboarding_lane_catalog.");
const postingIds = (max: number, from: string) => z.array(z.number().int().min(1)).min(1).max(max).describe(`1-${max} posting ids, from ${from}.`);
const days = z.number().int().min(1).max(365).optional();
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional();
const positive = z.number().int().min(1).optional();
const applicationNumber = z.number().int().min(1).describe("Tracker number, from scope_list_applications.");
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const threshold = (max: number) => z.number().int().min(1).max(max).nullable().optional();

export function registerCommands(server: McpServer, client: ScopeApiClient): void {
  const command = <S extends z.ZodRawShape>(name: string, { title, description, inputSchema, annotations, request }: Command<S>): void => {
    const handler = async (args: z.infer<z.ZodObject<S>>) => {
      const { method, path, body = {}, echo = body } = request(args);
      return toToolResult(path, await client.send(method, path, body), echo);
    };
    // The SDK infers its callback type per concrete schema, which a generic S cannot express.
    server.registerTool(name, { title, description, inputSchema, annotations }, handler as never);
  };

  // ---- AI work queue ----
  const queueItem = z.number().int().min(1).describe("The item id returned by scope_claim_ai_work.");
  command("scope_claim_ai_work", {
    title: "Claim the next AI task",
    description:
      "Takes the OLDEST waiting task of SCOPE's AI queue (strictly first in, first out) and returns its full instructions in data.prompt. Use it when the person says there is work in SCOPE. Do what the prompt says, then call scope_return_ai_work (or scope_fail_ai_work), then claim again until data is null. Calling it again before returning gives the same task. It is refused when the person selected another AI tool. The prompt may contain the person's resume text.",
    inputSchema: {},
    annotations: IDEMPOTENT,
    request: () => ({ method: "POST", path: "/ai-queue/claim", body: { agent: TUNNEL_AGENT } }),
  });
  command("scope_return_ai_work", {
    title: "Return the result of an AI task",
    description: "Delivers the result of the task claimed with scope_claim_ai_work, exactly in the format its prompt asked for. SCOPE then saves it (report, tracker, PDF or the screen waiting for it).",
    inputSchema: { id: queueItem, answer: z.string().min(1).max(500_000).describe("The complete result, in the format the prompt asked for.") },
    annotations: ADDITIVE,
    request: (a) => ({ method: "POST", path: `/ai-queue/${a.id}/answer`, body: { answer: a.answer }, echo: { id: a.id } }),
  });
  command("scope_fail_ai_work", {
    title: "Give up an AI task",
    description: "Closes the task claimed with scope_claim_ai_work as failed, with the reason the person will read in SCOPE. Use it only when you cannot do it.",
    inputSchema: { id: queueItem, reason: z.string().min(1).max(500).describe("Why it could not be done.") },
    annotations: IDEMPOTENT,
    request: (a) => ({ method: "POST", path: `/ai-queue/${a.id}/finish`, body: { error: a.reason } }),
  });

  // ---- Postings ----
  command("scope_add_posting", {
    title: "Add a posting read on a career page",
    description:
      "Saves one job opening you read on a company career page that SCOPE could not read by itself (AI queue task of kind career-site). Give url, or task and link (the task and link number from the task text). Copy title, location and description as written on the page. The same opening saved twice is not duplicated. Returns the outcome and the posting id.",
    inputSchema: {
      company: z.string().min(1).max(200).describe("Company name, as in the task."),
      title: z.string().min(1).max(300).describe("Job title, as written."),
      location: z.string().max(300).optional(),
      description: z.string().max(50_000).optional().describe("Full job description, as written; leave out when you only saw the title."),
      url: z.string().url().max(2000).optional().describe("The opening's own page."),
      task: z.string().max(100).optional().describe("The task reference from the task text, e.g. career-site:12."),
      link: z.number().int().min(1).optional().describe("The number of the opening's link in the task text."),
    },
    annotations: IDEMPOTENT,
    request: (a) => ({ method: "POST", path: "/postings", body: { ...a }, echo: { company: a.company, title: a.title } }),
  });
  command("scope_request_posting_recheck", {
    title: "Request posting recheck",
    description:
      "Asks SCOPE for a fresh extraction of ONE posting. Opens (or reuses, if one is already open) a re-evaluation case; the fetch is queued in the provider lane at its pace and the identity guard decides. It never changes eligibility by itself and never downgrades a provider. A posting proven gone (expired/404) is refused with terminal_needs_confirmation unless confirmTerminal is true. Read the result with scope_posting_rechecks.",
    inputSchema: {
      postingId: z.number().int().min(1).describe("The posting id (see scope_list_postings / scope_get_posting)."),
      condition: z.string().min(1).max(64).optional().describe("What is wrong, e.g. title_mismatch, identity_mismatch, description_quality. Default: manual. One open case per posting + condition."),
      confirmTerminal: z.boolean().optional().describe("true only after a human confirmed a posting proven expired/404 may be fetched once more."),
    },
    annotations: IDEMPOTENT,
    request: (a) => ({
      method: "POST",
      path: "/retrieval-retry/rechecks",
      body: { postingId: a.postingId, condition: a.condition ?? "manual", confirmTerminal: a.confirmTerminal === true, requestedBy: REQUESTED_BY },
    }),
  });
  command("scope_retry_postings_now", {
    title: "Retry failed postings now",
    description:
      "Makes postings that wait in the retrieval retry queue due immediately instead of at their scheduled time. Use it after the cause of a failure is gone. It only reschedules: workers still respect provider capacity. Returns requeued and skipped ids (skipped = not in the queue). For a posting that is not in the queue use scope_request_posting_recheck.",
    inputSchema: { postingIds: postingIds(200, "scope_retrieval_queue_items") },
    annotations: IDEMPOTENT,
    request: (a) => ({ method: "POST", path: "/retrieval-retry/retry-now", body: { postingIds: a.postingIds } }),
  });
  command("scope_send_to_onboarding", {
    title: "Send reviewed expired postings to onboarding",
    description:
      "For postings in the Expired view that a human reviewed and found NOT expired: sends them back to the pending queue held for onboarding (reason expired_misjudged) and resolves their retry row. Never deletes, never changes identity or content, refuses postings outside the Expired view. Read the certainty of each Expired row with scope_retrieval_queue_items.",
    inputSchema: { postingIds: postingIds(100, "scope_retrieval_queue_items with view expired") },
    annotations: IDEMPOTENT,
    request: (a) => ({ method: "POST", path: "/retrieval-retry/send-to-onboarding", body: { postingIds: a.postingIds } }),
  });
  command("scope_delete_postings", {
    title: "Delete postings permanently",
    description:
      "DESTRUCTIVE, cannot be undone. Deletes postings that are in a retrieval queue view (typically expired or mismatch). Call it only when the person asked to delete these postings. Postings outside the queue or with protected history (for example an application) are refused one by one with a reason. Returns deleted and refused.",
    inputSchema: {
      postingIds: postingIds(200, "scope_retrieval_queue_items"),
      confirmCount: z.number().int().min(1).describe("How many distinct postings you intend to delete. The API refuses the call when it differs from postingIds."),
    },
    annotations: DESTRUCTIVE,
    request: (a) => ({ method: "POST", path: "/retrieval-retry/delete", body: { postingIds: a.postingIds, confirmCount: a.confirmCount } }),
  });

  // ---- Onboarding lanes ----
  command("scope_run_onboarding", {
    title: "Run / continue provider onboarding (one step)",
    description:
      "Advances ONE step of the governed onboarding run of a provider lane (creates the run on the first call, then continues it from its persisted checkpoint). Refused with unknown_lane when the Lane Catalog does not know the provider. The step runs in the background at the lane's pace through the provider-scoped retrieval worker and the identity guard; a 429 only makes the step wait. Follow progress with scope_onboarding_workers and scope_onboarding_events.",
    inputSchema: { provider: z.string().min(1).max(200).describe("Provider key as shown by scope_onboarding, e.g. greenhouse-api or a host such as jpmc.fa.oraclecloud.com.") },
    annotations: { ...ADDITIVE, openWorldHint: true },
    request: (a) => ({ method: "POST", path: "/onboarding/run", body: { provider: a.provider } }),
  });
  command("scope_submit_lane_strategy", {
    title: "Submit a declarative Strategy for a lane",
    description:
      "Submits ONE declarative lane-level RecipeSpec (no executable code), validated once by the recipe schema. A valid Strategy becomes the next one the normal Discovery scheduler attempts, at the lane's pace; an invalid one, or one that already failed for this lane, is rejected with no change. It runs nothing and promotes nothing: the lane becomes Active only through the strict Discovery proof. Read scope_onboarding_unresolved first for evidence and prior attempts.",
    inputSchema: { lane, spec: z.record(z.string(), z.unknown()).describe("RecipeSpec: schemaVersion, provider (= the lane), steps. scope_recipes shows working examples.") },
    annotations: IDEMPOTENT,
    request: (a) => ({ method: "POST", path: `/onboarding/lanes/${encodeURIComponent(a.lane)}/strategy`, body: { spec: a.spec, requestedBy: REQUESTED_BY } }),
  });
  command("scope_revalidate_lane", {
    title: "Revalidate a lane",
    description:
      "Sends one onboarding lane back to prove its current Strategy again. Use it when a lane that used to work reads postings wrongly. The proof runs in the background; follow it with scope_onboarding_lane_catalog. A blocked lane is refused (409), an unknown one is 404.",
    inputSchema: { lane },
    annotations: IDEMPOTENT,
    request: (a) => ({ method: "POST", path: `/onboarding/lanes/${encodeURIComponent(a.lane)}/revalidate` }),
  });
  command("scope_delete_lane", {
    title: "Delete a lane's learned state",
    description:
      "DESTRUCTIVE, cannot be undone. Resets one onboarding lane to zero: what SCOPE learned about reading it is lost and Discovery starts over. Call it only when the person asked for it; to only re-check a lane use scope_revalidate_lane.",
    inputSchema: { lane, confirm: z.literal(true).describe("Must be true: the person confirmed that this lane is to be reset.") },
    annotations: DESTRUCTIVE,
    request: (a) => ({ method: "DELETE", path: `/onboarding/lanes/${encodeURIComponent(a.lane)}` }),
  });

  // ---- Running the system ----
  command("scope_stop", {
    title: "Stop SCOPE",
    description:
      "Stops ALL background work (mail intake, scan, ranking, discovery, onboarding): no new job starts and running ones drain. The API, web and MCP stay up and no data is lost. Returns at once; follow the drain with scope_runtime_control and undo it with scope_start. To pause one job only use scope_update_scheduler.",
    inputSchema: {},
    annotations: DESTRUCTIVE,
    request: () => ({ method: "POST", path: "/runtime-control/stop" }),
  });
  command("scope_start", {
    title: "Start SCOPE",
    description: "Undoes scope_stop: turns on again only the modules that were on before the stop. Answers 409 when there is no stop to undo.",
    inputSchema: {},
    annotations: IDEMPOTENT,
    request: () => ({ method: "POST", path: "/runtime-control/start" }),
  });
  command("scope_update_scheduler", {
    title: "Change a scheduled job",
    description:
      "Enables, disables or reschedules one scheduled job; it applies on the job's next tick. Send only what changes. mode daily needs dailyTime; mode interval needs windowStart, windowEnd and cadenceMinutes. Read the current values with scope_get_scheduler.",
    inputSchema: {
      name: z.enum(SCHEDULER_NAMES).describe("Scheduled job."),
      enabled: z.boolean().optional(),
      mode: z.enum(["daily", "interval"]).optional(),
      dailyTime: clock.describe("HH:MM server time, for mode daily."),
      windowStart: clock.describe("HH:MM start of the active window, for mode interval."),
      windowEnd: clock.describe("HH:MM end of the active window, after windowStart, for mode interval."),
      cadenceMinutes: z.number().int().min(1).max(1439).optional().describe("Minutes between runs, for mode interval."),
    },
    annotations: IDEMPOTENT,
    request: ({ name, ...body }) => ({ method: "PATCH", path: `/schedulers/${name}`, body }),
  });
  command("scope_create_backup", {
    title: "Back up the database",
    description: "Starts a manual database backup. Writes pause until it ends. Returns at once; follow it with scope_maintenance_status and see the file in scope_list_backups. Answers 409 when a backup or restore is already running.",
    inputSchema: {},
    annotations: ADDITIVE,
    request: () => ({ method: "POST", path: "/maintenance/backups" }),
  });

  // ---- Configuration: send only the fields to change; the API validates the resulting whole and answers with it ----
  command("scope_update_retrieval_policy", {
    title: "Change the retrieval policy",
    description:
      "Changes how SCOPE retries failed fetches, confirms that a posting expired and revalidates live ones. Send only the fields to change; workers use them on the next cycle. Read the current policy with scope_config section retrieval_retry.",
    inputSchema: {
      backoffMinutes: z.array(z.number().int().min(1)).min(1).optional().describe("Wait before each successive retry; the last value repeats."),
      maxIntervalMinutes: positive.describe("Longest wait between two retries."),
      maxAttempts: positive.describe("Attempts before a posting counts as exhausted."),
      horizonHours: positive.describe("Hours after which retries stop."),
      batchSize: positive,
      httpTimeoutMs: positive,
      browserTimeoutMs: positive,
      browserHydrationMs: positive,
      mismatchAction: z.string().optional().describe("What happens to a posting whose page shows another job; an invalid value is refused with the valid list."),
      maxParallelLanes: positive,
      cycleBudgetMinutes: positive,
      notFoundConfirmations: positive.describe("Consecutive HTTP 404 answers that prove a posting expired."),
      throttleJitterPercent: z.number().int().min(0).max(90).optional(),
      boardRunCap: positive,
      fairWindowFactor: positive,
      expiredRecheckIntervalHours: positive.describe("Hours between rechecks of an Expired posting."),
      expiredRecheckBatch: positive,
      revalidationIntervalHours: positive.describe("Hours between revalidations of a live posting."),
      revalidationBatch: positive,
      revalidationConfirmations: positive.describe("Consecutive expiry reads before a live posting becomes Expired."),
      expiredDeleteGraceDays: z.number().int().min(0).optional().describe("Days an Expired posting is kept before it is deleted."),
      staleMaxAgeDays: positive.describe("A posting older than this many days becomes Expired."),
    },
    annotations: IDEMPOTENT,
    request: (body) => ({ method: "PATCH", path: "/retrieval-retry/settings", body }),
  });
  command("scope_update_worker_limits", {
    title: "Change onboarding worker limits",
    description: "Sets how many onboarding workers of each class may run at once; applies on the next pool pass. Send only the classes to change. Read limits and allowed range with scope_config section onboarding_workers.",
    inputSchema: { execution: positive, discovery: positive, heavy: positive, retry: positive },
    annotations: IDEMPOTENT,
    request: (body) => ({ method: "PATCH", path: "/onboarding/pool/settings", body }),
  });
  command("scope_update_system_settings", {
    title: "Change logging and observability settings",
    description:
      "Changes log retention and the onboarding metrics: collection interval, history retention and alert thresholds. Send only what changes; a null threshold disables that alert. Shorter retention removes older logs or metrics at the next cleanup. Read current values with scope_config section system.",
    inputSchema: {
      logging: z.object({ retentionDays: z.number().int().min(1).max(365) }).optional(),
      onboardingObservability: z
        .object({
          aggregationIntervalMinutes: z.number().int().min(1).max(60).optional(),
          retention: z.object({ detailedDays: days, hourlyDays: days, laneProviderDays: days }).optional(),
          alerts: z
            .object({
              executionStarvationMinutes: positive,
              coverageGapIntervals: z.number().int().min(1).max(288).optional(),
              queueDepthWarning: threshold(1_000_000),
              lowSlotUtilization: z.object({ thresholdPercent: z.number().int().min(1).max(100), durationMinutes: z.number().int().min(1).max(1440) }).nullable().optional(),
              successRatioWarning: threshold(100),
            })
            .optional(),
        })
        .optional(),
    },
    annotations: DESTRUCTIVE,
    request: (body) => ({ method: "PATCH", path: "/system/settings", body }),
  });
  command("scope_update_backup_settings", {
    title: "Change the backup schedule",
    description: "Changes the automatic database backup: on/off, time of day and how many days backups are kept. Send only what changes. Shorter retention removes older backups. Read current values with scope_maintenance_status.",
    inputSchema: { autoEnabled: z.boolean().optional(), dailyTime: clock.describe("HH:MM server time."), retentionDays: days },
    annotations: DESTRUCTIVE,
    request: (body) => ({ method: "PATCH", path: "/maintenance/settings", body }),
  });

  // ---- Applications and follow-ups ----
  command("scope_set_application_status", {
    title: "Set application status",
    description:
      "Changes the status of one tracked application (Evaluated, Applied, Responded, Interview, Offer, Rejected, Discarded, SKIP). Use it only for something the person says happened.",
    inputSchema: { applicationNumber, status: z.string().min(1).max(40).describe("New status.") },
    annotations: IDEMPOTENT,
    request: (a) => ({ method: "PATCH", path: `/applications/${a.applicationNumber}/status`, body: { status: a.status } }),
  });
  command("scope_delete_application", {
    title: "Delete tracked application",
    description:
      "DESTRUCTIVE, cannot be undone. Removes one application row from the tracker. Call it only when the person asked; dryRun true first shows what would be removed.",
    inputSchema: { applicationNumber, dryRun: z.boolean().optional().describe("true = change nothing.") },
    annotations: DESTRUCTIVE,
    request: (a) => ({ method: "DELETE", path: `/applications/${a.applicationNumber}`, body: { dryRun: a.dryRun === true } }),
  });
  command("scope_log_followup", {
    title: "Log a follow-up",
    description: "Records a follow-up the person already made. It sends no message to anyone.",
    inputSchema: {
      appNum: applicationNumber,
      company: z.string().min(1).max(80),
      role: z.string().max(80).optional(),
      date: isoDate.optional().describe("YYYY-MM-DD, default today."),
      channel: z.enum(FOLLOWUP_CHANNELS).optional(),
      contact: z.string().max(120).optional(),
      notes: z.string().max(1000).optional(),
    },
    annotations: ADDITIVE,
    request: (body) => ({ method: "POST", path: "/followups", body }),
  });
  command("scope_delete_followup", {
    title: "Delete a logged follow-up",
    description: "DESTRUCTIVE. Removes one entry of the follow-up log, by its number. Numbers are listed by scope_followups or returned by scope_log_followup.",
    inputSchema: { num: z.number().int().min(1).describe("Log entry number.") },
    annotations: DESTRUCTIVE,
    request: (a) => ({ method: "DELETE", path: `/followups/${a.num}` }),
  });
  command("scope_pin_followup_date", {
    title: "Pin the next follow-up date",
    description: "Sets the date of the next follow-up of one application, replacing the date the cadence computes.",
    inputSchema: { appNum: applicationNumber, date: isoDate.describe("YYYY-MM-DD.") },
    annotations: IDEMPOTENT,
    request: (a) => ({ method: "POST", path: `/followups/pins/${a.appNum}`, body: { date: a.date } }),
  });
  command("scope_unpin_followup_date", {
    title: "Unpin the next follow-up date",
    description: "Removes a pinned next date; the cadence computes it again.",
    inputSchema: { appNum: applicationNumber },
    annotations: IDEMPOTENT,
    request: (a) => ({ method: "DELETE", path: `/followups/pins/${a.appNum}` }),
  });
  command("scope_update_followup_cadence", {
    title: "Change the follow-up cadence",
    description: "Changes the days between follow-ups. Send only what changes; read current values with scope_followup_cadence.",
    inputSchema: Object.fromEntries(CADENCE_KEYS.map((key) => [key, z.number().int().min(0).max(365).optional()])),
    annotations: IDEMPOTENT,
    request: (body) => ({ method: "PATCH", path: "/followups/cadence", body }),
  });

  // ---- Settings of the person ----
  command("scope_update_profile", {
    title: "Change the profile",
    description: "Changes contact, target roles or compensation in the profile. Send only what changes; the previous file is backed up. The resume is not touched.",
    inputSchema: {
      name: z.string().min(1).max(200).optional(),
      email: z.string().email().optional(),
      location: z.string().min(1).max(200).optional(),
      roles: z.array(z.string().min(1).max(100)).min(1).max(6).optional().describe("Primary target roles; replaces the list."),
      compMin: z.number().int().min(1).optional().describe("Sent together with compMax."),
      compMax: z.number().int().min(1).optional(),
      currency: z.string().min(1).max(10).optional(),
      remote: z.string().min(1).max(100).optional().describe("Location flexibility."),
    },
    annotations: IDEMPOTENT,
    request: (body) => ({ method: "PATCH", path: "/profile", body }),
  });
  command("scope_update_search_filters", {
    title: "Change the search filters",
    description: "DESTRUCTIVE. Replaces the title keywords the scanner searches for and, when given, the allowed locations. Other portal settings are kept and the previous file is backed up.",
    inputSchema: {
      roles: z.array(z.string().min(1).max(100)).min(1).max(24).describe("Title keywords."),
      location: z.array(z.string().min(1).max(100)).max(50).optional().describe("Allowed locations."),
    },
    annotations: DESTRUCTIVE,
    request: (body) => ({ method: "PATCH", path: "/portals/search-filters", body }),
  });
}
