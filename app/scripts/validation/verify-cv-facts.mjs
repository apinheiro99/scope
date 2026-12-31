#!/usr/bin/env node
import { runCli } from '../../src/cv/fact-verification.mjs';

process.exitCode = runCli();
