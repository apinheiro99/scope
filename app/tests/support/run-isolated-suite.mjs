#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { finish } from '../helpers.mjs';

const file = process.argv[2];
if (!file) {
  console.error('usage: node tests/support/run-isolated-suite.mjs <suite>');
  process.exit(2);
}

await import(pathToFileURL(file).href);
finish();
