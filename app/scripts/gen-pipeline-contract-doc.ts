// Generates docs/PIPELINE_STAGE_CONTRACTS.md from src/lib/pipeline-registry.ts
// so the contract has ONE source (Taiga SCOPE Story #189).
//
//   node scripts/gen-pipeline-contract-doc.ts          # write the doc
//   node scripts/gen-pipeline-contract-doc.ts --check  # exit 1 if the doc drifted
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ARROWS, CONTRACT_FACETS, JOBS, PERSISTED_KEYS, PIPELINE_CONTRACT_VERSION, STAGES, STAGE_STATUSES } from "../src/lib/pipeline-registry.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const DOC_PATH = join(ROOT, "docs", "PIPELINE_STAGE_CONTRACTS.md");

const stageName = (id: string): string => STAGES.find((s) => s.id === id)?.name ?? id;
const cell = (s: string): string => s.replace(/\|/g, "\\|");

export function renderContractDoc(): string {
  const out: string[] = [];
  out.push(`# Pipeline stage contracts (v${PIPELINE_CONTRACT_VERSION})`);
  out.push("");
  out.push("<!-- GENERATED from src/lib/pipeline-registry.ts by scripts/gen-pipeline-contract-doc.ts. Do not edit by hand: change the registry and regenerate. A test fails when this file drifts. -->");
  out.push("");
  out.push("Origin: Taiga SCOPE Epic #186, Story #189. The component names below are approved and immutable. This is the TARGET contract; the `As-is` column says what the code does today. Nothing here changes runtime behavior.");
  out.push("");
  out.push("```");
  out.push("Email Intake and ATS Source Scan -> Unified Intake Queue -> Opportunity Extraction -> Posting Enrichment -> Canonical Postings -> Opportunity Ranking");
  out.push("ATS Source Discovery (independent): Canonical Postings signals -> Discovery -> enabled sources -> ATS Source Scan");
  out.push("```");
  out.push("");
  out.push("## Stages");
  out.push("");
  out.push("| Id | Component | Role | As-is |");
  out.push("|---|---|---|---|");
  for (const s of STAGES) out.push(`| \`${s.id}\` | ${s.name} | ${cell(s.role)} | ${cell(s.asIs)} |`);
  out.push("");
  out.push("## Shared vocabulary");
  out.push("");
  out.push(`Unit-of-work status, used by every stage: ${STAGE_STATUSES.map((s) => `\`${s}\``).join(", ")}.`);
  out.push("");
  out.push(`Every arrow defines the same seven facets: ${CONTRACT_FACETS.map((f) => `\`${f}\``).join(", ")}.`);
  out.push("");
  out.push("## Arrows");
  for (const a of ARROWS) {
    out.push("");
    out.push(`### ${a.id}: ${stageName(a.from)} -> ${stageName(a.to)}`);
    out.push("");
    out.push("| Facet | Contract |");
    out.push("|---|---|");
    for (const f of CONTRACT_FACETS) out.push(`| ${f} | ${cell(a.contract[f])} |`);
    out.push(`| implemented by | ${cell(a.implementedBy)} |`);
  }
  out.push("");
  out.push("## Scheduler jobs");
  out.push("");
  out.push("| Job key (persisted) | UI label today | Runs today | Target stage | Unit | Log file |");
  out.push("|---|---|---|---|---|---|");
  for (const j of JOBS) out.push(`| \`${j.key}\` | ${j.uiLabel} | ${stageName(j.currentStage)} (\`${j.spawns}\`) | ${stageName(j.targetStage)} | \`${j.unit}\` | \`${j.logFile}\` |`);
  out.push("");
  out.push("## Persisted-key checklist");
  out.push("");
  out.push("Nothing is renamed by Story #189. This is the checklist a future rename must cover with one controlled migration.");
  out.push("");
  out.push("| Where it is stored | Keys today | Rename policy |");
  out.push("|---|---|---|");
  for (const p of PERSISTED_KEYS) out.push(`| ${cell(p.where)} | ${p.keys.map((k) => `\`${k}\``).join(", ")} | ${cell(p.renamePolicy)} |`);
  out.push("");
  return out.join("\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const next = renderContractDoc();
  if (process.argv.includes("--check")) {
    let current = "";
    try {
      current = readFileSync(DOC_PATH, "utf8");
    } catch {
      /* missing doc counts as drift */
    }
    if (current !== next) {
      console.error(`${DOC_PATH} is out of date; run: node scripts/gen-pipeline-contract-doc.ts`);
      process.exit(1);
    }
    console.log("pipeline contract doc is up to date");
  } else {
    writeFileSync(DOC_PATH, next);
    console.log(`wrote ${DOC_PATH}`);
  }
}
