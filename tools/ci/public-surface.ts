// Public Release Check: fails when tracked files contain private material. Every project has it, published or not.
// Reports file, line and category only; matched values are never printed.
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import process from "node:process";

const FORBIDDEN_PATHS = [/(^|\/)\.env(?!\.example$)(\.[^/]*)?$/, /\.(pem|key|p12|pfx|crt|cer)$/i, /(^|\/)(CLAUDE|AGENTS)\.md$|(^|\/)\.claude\//];
// This project's own private paths.
const PRIVATE_PATHS = [/^app\/(cv\.md$|reports\/|data\/|interview-prep\/|jds\/|output\/)(?!.*\.gitkeep$)/];
// The checker necessarily contains the patterns it detects.
const PATTERN_FILES = new Set(["tools/ci/public-surface.ts"]);

const CONTENT_RULES = [
  ["private-key-block", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["certificate-block", /-----BEGIN CERTIFICATE-----/],
  ["token-format", /\b(ghp_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/],
  // Not a secret: placeholders, fixtures marked "not-a-", URLs without credentials, and code:
  // templates, regex literals, numbers, and unquoted identifiers. The digit or symbol must be in the value itself.
  ["secret-assignment", /\b[A-Z0-9_]*(SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY)[A-Z0-9_]*["']?\s*[=:]\s*["']?(?!\s|["']|<|\$|\.\.\.|changeme|example|placeholder|dummy|REDACTED|[^\s"']*(your[-_]|not-a-|\$\{|\.\.\.)|\?|\/\^|[\d_]+(?![^\s,;)}])|(?<!["'])[a-z_]+\d?\s*[,;)}\]]|https?:\/\/(?![^\s"'/]*@))(?=[^\s"'.([,;]*[\d_/+=-])[^\s"'.([,;]{8,}/i],
  // 10.0.0.x, 172.16.0.x, 192.168.0.x and 192.168.1.1 are the generic addresses for examples and tests.
  ["private-network-address", /(?<![\d.])(?!10\.0\.0\.|172\.16\.0\.|192\.168\.0\.|192\.168\.1\.1(?!\d))(192\.168|10\.\d{1,3}|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?![\d.])/],
  // env.local and settings.local are file names; example*.local and *.invalid are documentation names.
  ["private-hostname", /(?<![a-z0-9-])(?!(env|settings)\.local\b|example[a-z0-9-]*\.|metadata\.google\.internal|google\.internal)[a-z0-9-]+\.(lab|internal|local)\b|\btruenas\b/i],
];

const findings = [];
const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
for (const file of files) {
  if ([...FORBIDDEN_PATHS, ...PRIVATE_PATHS].some((re) => re.test(file))) findings.push(`${file}:0 forbidden-path`);
  if (PATTERN_FILES.has(file) || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
  readFileSync(file, "utf8").split("\n").forEach((line, i) => {
    for (const [category, re] of CONTENT_RULES) if (re.test(line)) findings.push(`${file}:${i + 1} ${category}`);
  });
}

for (const finding of findings) console.error(`public-surface: ${finding}`);
if (findings.length > 0) {
  console.error(`public-surface: ${findings.length} findings`);
  process.exit(1);
}
console.log(`public-surface: ${files.length} tracked files clean`);
