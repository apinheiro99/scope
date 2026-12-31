#!/usr/bin/env node
import { runCli } from '../../src/scan/portal-verification.mjs';

runCli().catch((err) => {
  console.error(`verify-portals failed: ${err.message}`);
  process.exitCode = 1;
});
