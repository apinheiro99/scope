// Vocabulary of the resume match: the concepts a posting can ask for and a resume can prove.
// Named tools come from the shared skill extractor; this file adds the engineering domains and the non-engineering
// fields that extractor does not cover. Terms present in almost every posting (teamwork, communication, agile) are left
// out on purpose: a term that every document contains separates nothing (inverse document frequency of zero).
// @ts-expect-error legacy .mjs without types
import { extractSkills } from "../profile/skill-extract.mjs";

const DOMAIN_CONCEPTS: readonly (readonly [string, RegExp])[] = [
  ["Distributed systems", /\bdistributed (systems?|computing|services)\b/i],
  ["Microservices", /\bmicro-?services?\b/i],
  ["API design", /\b(rest(ful)?|web|http) ?apis?\b|\bapi (design|development)\b|\bapis\b/i],
  ["Backend development", /\bback-?end\b|\bserver-side\b/i],
  ["Frontend development", /\bfront-?end\b/i],
  ["Mobile development", /\b(ios|android|mobile) (app|apps|development|engineer\w*|sdk)\b/i],
  ["Real-time systems", /\breal-?time\b|\blow[- ]latency\b/i],
  ["Concurrency", /\bconcurren(t|cy)\b|\bmulti-?thread\w*|\basync(hronous|io)?\b/i],
  ["Data pipelines", /\bdata (pipelines?|ingestion|engineering)\b|\be[tl][tl]\b/i],
  ["Data warehousing", /\bdata (warehous\w+|lakes?|lakehouse|model+ing)\b/i],
  ["Streaming", /\bstream(ing)? (data|process\w*|platform)\b|\bevent[- ]driven\b/i],
  ["Observability", /\bobservability\b|\b(monitoring|alerting|telemetry)\b/i],
  ["Reliability engineering", /\bsite reliability\b|\bSRE\b|\bincident (response|management)\b|\bon-?call\b/i],
  ["Infrastructure as code", /\binfrastructure[- ]as[- ]code\b|\bIaC\b|\bterraform\b|\bansible\b|\binfrastructure automation\b/i],
  ["Linux", /\blinux\b|\bunix\b/i],
  ["Networking", /\bTCP\/?IP\b|\bnetwork (protocols?|engineering|programming|security)\b|\bBGP\b/i],
  ["Security engineering", /\b(application|cloud|information|cyber) ?security\b|\bpenetration test\w*|\bthreat model\w*/i],
  ["Cloud platforms", /\bcloud(-native| platforms?| infrastructure| services| computing)\b/i],
  ["GPU computing", /\bGPUs?\b|\bCUDA\b|\bGPGPU\b/i],
  ["High-performance computing", /\bHPC\b|\bhigh[- ]performance computing\b|\bparallel (computing|programming)\b|\bMPI\b/i],
  ["Performance engineering", /\bperformance (engineering|optimi[sz]ation|tuning|analysis|profiling)\b/i],
  ["Scientific computing", /\bscientific computing\b|\bnumerical (methods|analysis|simulation)\b/i],
  ["Simulation", /\bsimulat(ion|ions|or|ors)\b/i],
  ["Machine learning", /\bmachine learning\b|\bML\b|\bdeep learning\b/i],
  ["Generative AI", /\bgenerative AI\b|\bgen ?AI\b|\bLLMs?\b|\blarge language models?\b|\bfoundation models?\b/i],
  ["AI agents", /\bAI agents?\b|\bagentic\b|\bmulti-agent\b/i],
  ["Retrieval and embeddings", /\bRAG\b|\bretrieval[- ]augmented\b|\bvector (databases?|search|stores?)\b|\bembeddings\b/i],
  ["Applied research", /\bapplied research\b|\bresearch (engineer|scientist)\w*|\bpublications?\b/i],
  ["Statistics", /\bstatistic(s|al)\b|\bA\/B test\w*|\bexperiment(ation| design)\b/i],
  ["Robotics", /\brobot(ics|ic|s)?\b|\bROS2?\b/i],
  ["Embedded systems", /\bembedded (systems?|software|linux|c)\b|\bfirmware\b|\bRTOS\b|\bmicrocontrollers?\b/i],
  ["Hardware design", /\bFPGAs?\b|\bASICs?\b|\bverilog\b|\bVHDL\b|\bRTL\b|\bPCB\b|\bcircuit design\b/i],
  ["Mechanical engineering", /\bmechanical (engineering|design)\b|\bCAD\b|\bsolidworks\b/i],
  ["Systems engineering", /\bsystems? engineering\b|\bMBSE\b|\bSysML\b/i],
  ["Aerospace", /\baerospace\b|\bavionics\b|\bflight (software|test)\b|\bairworthiness\b/i],
  ["Security clearance", /\b(security|secret|TS\/SCI|top secret)[- ]clearance\b|\bTS\/SCI\b/i],
  ["Financial systems", /\bfin-?tech\b|\bfinancial (systems?|services|markets?|products?)\b|\btrading\b|\bpayments?\b/i],
  ["Regulated environments", /\bregulated\b|\bSOX\b|\bHIPAA\b|\bPCI\b|\bSOC ?2\b/i],
  ["Healthcare", /\bclinical\b|\bpatients?\b|\belectronic health records?\b|\bEHR\b/i],
  ["Test automation", /\btest automation\b|\bautomated test\w*|\bintegration test\w*|\bunit test\w*/i],
  ["System design", /\bsystems? (design|architecture)\b|\bsoftware architecture\b|\barchitect(ing)? (scalable|systems|solutions)\b/i],
  ["Technical leadership", /\btechnical (leadership|lead|direction)\b|\bmentor(ing|ship)?\b/i],
  ["People management", /\b(manage|lead|build)(s|ing)? (a |an )?(team|teams|engineers|managers)\b|\bpeople manage\w*|\bdirect reports\b/i],
  ["Product management", /\bproduct (manage\w+|roadmaps?|strategy)\b/i],
  ["Program management", /\b(program|project) manage\w+\b/i],
  ["Sales", /\bsales (quota|cycles?|process|pipeline|experience)\b|\bquota\b|\bprospecting\b|\baccount executive\b/i],
  ["Customer-facing delivery", /\bcustomer[- ]facing\b|\bpre-?sales\b|\bsolutions? (engineer|architect)\w*|\bcustomer success\b/i],
  ["Marketing", /\b(product|digital|growth|brand) marketing\b|\bdemand generation\b|\bSEO\b/i],
  ["Accounting and finance", /\baccounting\b|\bGAAP\b|\bfinancial (reporting|analysis|planning)\b|\bCPA\b/i],
  ["Product design", /\bfigma\b|\bUX\b|\buser (experience|research)\b|\bvisual design\b/i],
  ["Supply chain", /\bsupply chain\b|\bprocurement\b|\blogistics\b/i],
  ["Manufacturing", /\bmanufacturing\b|\blean manufacturing\b/i],
];

/** Knowing the first proves the second; never the reverse. */
const IMPLIES: Readonly<Record<string, readonly string[]>> = {
  PostgreSQL: ["SQL"], MySQL: ["SQL"], Snowflake: ["SQL"], BigQuery: ["SQL"],
  TypeScript: ["JavaScript"], React: ["JavaScript", "Frontend development"], "Next.js": ["React", "JavaScript", "Frontend development"],
  FastAPI: ["Python", "API design", "Backend development"], Django: ["Python", "Backend development"], Flask: ["Python", "Backend development"],
  PyTorch: ["Python", "Machine learning"], TensorFlow: ["Machine learning"], LLMs: ["Generative AI"], RAG: ["Generative AI", "Retrieval and embeddings"],
  Prometheus: ["Observability"], Grafana: ["Observability"], Datadog: ["Observability"], Kubernetes: ["Docker"],
  AWS: ["Cloud platforms"], GCP: ["Cloud platforms"], Azure: ["Cloud platforms"], "GitLab CI": ["CI/CD"], "GitHub Actions": ["CI/CD"],
};

/** Concepts named in a text. */
export function conceptsIn(text: string): Set<string> {
  const found = new Set<string>(extractSkills(text) as Set<string>);
  for (const [name, pattern] of DOMAIN_CONCEPTS) if (pattern.test(text)) found.add(name);
  return found;
}

/** Concepts a resume proves: the ones it names plus the ones those imply. */
export function provenConcepts(resumeText: string): Set<string> {
  const proven = conceptsIn(resumeText);
  for (const name of [...proven]) for (const implied of IMPLIES[name] ?? []) proven.add(implied);
  return proven;
}
