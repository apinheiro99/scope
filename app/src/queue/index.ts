#!/usr/bin/env node
/**
 * queue.ts — read and move the posting queue (postings.queue_state, Taiga SCOPE Story #254 / Issue #260).
 *
 *   node src/queue/index.ts list [--state pending|processed|expired] [--limit N] [--json]
 *   node src/queue/index.ts mark <posting-id|url> <pending|processed|expired>
 *   node src/queue/index.ts add <url|local:jds/file> --company <name> --title <title> [--location <place>]
 *
 * The queue is the canonical postings model (src/posting-queue-store.ts); there is no markdown file.
 * `list` defaults to the pending postings, oldest first. `mark` moves one posting to a lifecycle state.
 * `add` queues a posting found by hand (Posting Enrichment decides identity: a known URL is a duplicate).
 */
import { openDriver } from '../lib/pipeline-db-path.ts';
import { enrichPosting } from '../posting-enrichment.ts';
import { listQueued, QUEUE_STATES, setQueueState, setQueueStateByUrl, type QueueState } from '../posting-queue-store.ts';

const USAGE = 'Usage: node src/queue/index.ts list [--state pending|processed|expired] [--limit N] [--json]\n       node src/queue/index.ts mark <posting-id|url> <pending|processed|expired>\n       node src/queue/index.ts add <url|local:jds/file> --company <name> --title <title> [--location <place>]';
const args = process.argv.slice(2);
const fail = (msg: string): never => { console.error(`${msg}\n${USAGE}`); process.exit(1); };
const flag = (name: string): string | null => { const i = args.indexOf(name); return i >= 0 && i + 1 < args.length ? args[i + 1] : null; };
const asState = (v: string | null): QueueState => (QUEUE_STATES as readonly string[]).includes(v ?? '') ? (v as QueueState) : fail(`Invalid state "${v}"`);

const [command] = args;
const db = await openDriver();
try {
  if (command === 'list') {
    const state = asState(flag('--state') ?? 'pending');
    const limitArg = flag('--limit');
    const limit = limitArg === null ? Infinity : Number.parseInt(limitArg, 10);
    if (!(limit > 0)) fail(`Invalid --limit "${limitArg}"`);
    const rows = (await listQueued(db, state)).slice(0, limit);
    if (args.includes('--json')) console.log(JSON.stringify(rows, null, 2));
    else for (const p of rows) console.log([p.postingId, p.url ?? '', p.company, p.title, p.location ?? '', p.postedAt ?? '', p.onboardingHold ? `held:${p.onboardingHold}` : ''].join(' | '));
  } else if (command === 'mark') {
    const [, target, state] = args;
    if (!target) fail('mark needs a posting id or URL');
    const to = asState(state ?? null);
    const moved = /^\d+$/.test(target) ? await setQueueState(db, Number(target), to) : await setQueueStateByUrl(db, target, to);
    if (!moved) { console.error(`No posting matches "${target}"`); process.exit(1); }
    console.log(`${target} -> ${to}`);
  } else if (command === 'add') {
    const url = args[1];
    const company = flag('--company');
    const title = flag('--title');
    if (!url || url.startsWith('--') || !company || !title) fail('add needs <url> --company <name> --title <title>');
    const r = await enrichPosting(db, {
      origin: 'ats', url, provider: 'manual', company: company!, title: title!, location: flag('--location'),
      snapshot: { contentType: 'text/plain', sourceMethod: 'manual', payload: null, captureStatus: 'partial' },
    });
    console.log(`${r.outcome}: ${r.canonicalUrl}${r.postingId ? ` (posting ${r.postingId})` : ''}`);
  } else {
    fail(command ? `Unknown command "${command}"` : 'Missing command');
  }
} finally {
  await db.close();
}
