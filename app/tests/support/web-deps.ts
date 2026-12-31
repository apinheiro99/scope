// tests/support/web-deps.ts — the web app's pinned dependencies, for suites that live outside web/.
//
// The web tests used to sit inside web/, so `import ts from "typescript"` resolved to web/node_modules (TypeScript 6,
// js-yaml 4). Under tests/web, Node resolves bare specifiers from app/node_modules instead — a different major of both
// (TypeScript 7, js-yaml 5), which would silently change what the AST guardrails and YAML loaders test. Suites that need
// a web dependency import it from here, so the version under test is the one the web app ships with.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const webRequire = createRequire(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'package.json'));

export const ts: any = webRequire('typescript');
export const yaml: any = webRequire('js-yaml');
