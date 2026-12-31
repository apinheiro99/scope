// Single-posting expiry check for boards whose lists cannot be shown complete (Oracle Cloud, Workday, Amazon, iCIMS).
// "expired" needs a definite answer: 404/410. Everything else
// (empty 200, 403, 429, 5xx, timeout, odd shape) is "undetermined".
import { DEFAULT_USER_AGENT } from "../http/user-agent.mjs";
// @ts-expect-error -- api.mjs ships no declarations
import { resolveAtsApi } from "./api.mjs";

export type ProbeResult = "expired" | "live" | "undetermined";
export interface Probe { apiUrl: string; kind: "status" | "oracle" }

const ORACLE = /^https:\/\/([a-z0-9-]+\.fa\.(?:[a-z0-9-]+\.)?(?:ocs\.)?oraclecloud\.com)\/hcmUI\/CandidateExperience\/[\w-]+\/sites\/([\w-]+)\/(?:requisitions\/preview|job)\/(\d+)/;
const AMAZON = /^https:\/\/(?:www\.)?amazon\.jobs\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?jobs\/\d+/i;
const ICIMS = /^https:\/\/[\w-]+\.icims\.com\/jobs\/\d+\//;

export function probeOf(url: string): Probe | null {
  const o = url.match(ORACLE);
  if (o) return { kind: "oracle", apiUrl: `https://${o[1]}/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails?onlyData=true&finder=ById;Id=%22${o[3]}%22,siteNumber=${o[2]}` };
  const ats = resolveAtsApi(url);
  if (ats?.ats === "workday") return { kind: "status", apiUrl: ats.apiUrl };
  return AMAZON.test(url) || ICIMS.test(url) ? { kind: "status", apiUrl: url } : null;
}

export function classifyProbe(kind: Probe["kind"], status: number, body: unknown): ProbeResult {
  if (status === 404 || status === 410) return "expired";
  if (status !== 200) return "undetermined";
  if (kind === "status") return "live";
  const items = (body as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return "undetermined";
  return items.length ? "live" : "undetermined"; // an empty answer is not yet shown to mean closed
}

export async function probePosting({ kind, apiUrl }: Probe): Promise<ProbeResult> {
  try {
    const get = () => fetch(apiUrl, { headers: { "user-agent": DEFAULT_USER_AGENT }, signal: AbortSignal.timeout(15_000) });
    let res = await get();
    if (res.status === 429) {
      await new Promise((done) => setTimeout(done, 5_000));
      res = await get();
    }
    return classifyProbe(kind, res.status, kind === "oracle" && res.ok ? await res.json() : null);
  } catch {
    return "undetermined";
  }
}
