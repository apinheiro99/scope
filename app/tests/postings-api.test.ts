// tests/postings-api.test.ts — Taiga Story #188 (Issue #185): GET /postings and
// GET /postings/summary read the canonical stores. Isolated temp PostgreSQL file via
// SCOPE_DB (never the operational PostgreSQL test database); rows are real
// inserts into the migrated schema, not mocks of the read model.
import { pass, fail, createSandbox, releaseSandbox, ROOT } from './helpers.mjs';
import { pathToFileURL } from 'url';
import { join } from 'path';

const sandbox = createSandbox('postings-api-test-');
const priorScopeDb = process.env.SCOPE_DB; // the runner's hermetic baseline, restored exactly below
process.env.SCOPE_DB = join(sandbox, 'scope-test.db');

const { buildServer } = await import(pathToFileURL(join(ROOT, 'src', 'observability-api', 'server.ts')).href);
const { getDriver, resetDbForTests } = await import(pathToFileURL(join(ROOT, 'src', 'observability-api', 'db.ts')).href);
resetDbForTests();
const app = buildServer();

const check = (ok: boolean, msg: string, detail?: unknown) =>
  ok ? pass(msg) : fail(`${msg}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`);
const get = async (url: string) => {
  const res = await app.inject({ method: 'GET', url });
  return { code: res.statusCode, body: res.json() };
};

try {
  // empty canonical store -> no_data, never a fake empty "ok"
  {
    const list = await get('/postings');
    check(list.body.status === 'no_data', 'GET /postings on an empty store is no_data', list.body);
    const sum = await get('/postings/summary');
    check(sum.body.status === 'no_data', 'GET /postings/summary on an empty store is no_data', sum.body);
  }

  // seed: 5 postings -> pending (3), processed (1), expired (1)
  const db = getDriver();
  const now = '2026-10-01T00:00:00.000Z';
  await db.exec(`INSERT INTO companies (id, name, created_at) VALUES (1, 'Acme', '${now}'), (2, 'Zeta', '${now}')`);
  const mk = async (id: number, company: number | null, title: string, url: string, seen: string, provider: string, state = 'pending', postedAt: string | null = null) => {
    await db.exec(`INSERT INTO postings (id, company_id, title, queue_state, posted_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, [id, company, title, state, postedAt, now, now]);
    await db.exec(`INSERT INTO posting_sources (posting_id, provider, canonical_url, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)`, [id, provider, url, seen, seen]);
  };
  await mk(1, 1, 'Backend Engineer', 'https://a/1', '2026-09-01T10:00:00.000Z', 'greenhouse-api', 'pending', '2026-08-20');
  await mk(2, 1, 'Data 50%_Engineer', 'https://a/2', '2026-09-02T10:00:00.000Z', 'greenhouse-api');
  await mk(3, 2, 'Platform Engineer', 'https://a/3', '2026-09-03T10:00:00.000Z', 'ashby-api', 'processed');
  await mk(4, 2, 'Old Role', 'https://a/4', '2026-09-04T10:00:00.000Z', 'ashby-api', 'expired');
  await mk(5, null, 'Orphan Company Role', 'https://a/5', '2026-09-05T10:00:00.000Z', 'gmail:X');
  await db.exec(`INSERT INTO posting_facts (posting_id, location, company_name, extracted_at) VALUES (1, 'Old City', NULL, ?), (1, 'Remote', NULL, ?), (1, '', NULL, ?), (5, NULL, 'Facts Co', ?)`,
    ['2026-09-01T00:00:00.000Z', '2026-09-02T00:00:00.000Z', '2026-09-03T00:00:00.000Z', now]);

  // The Inbox lists verified postings only (Story #451): a retrieval_verified liveness event is how a posting is known to
  // have passed the ladder and the identity guard. The five seeded postings have passed.
  for (const id of [1, 2, 3, 4, 5]) {
    await db.exec(`INSERT INTO liveness_events (posting_id, result, code, reason, checked_at) VALUES (?, 'active', 'retrieval_verified', 'seed', ?)`, [id, now]);
  }

  {
    const s = (await get('/postings/summary')).body;
    check(s.status === 'ok' && s.data.total === 5, 'summary total reconciles with seeded postings', s);
    check(JSON.stringify(s.data.byState) === JSON.stringify({ pending: 3, processed: 1, expired: 1 }), 'summary byState reconciles', s.data.byState);
    check(s.data.byProvider.find((p: { provider: string }) => p.provider === 'greenhouse-api')?.count === 2, 'summary byProvider counts', s.data.byProvider);
  }

  {
    const r = (await get('/postings')).body;
    check(r.status === 'ok' && r.data.total === 5 && r.data.items.length === 5, 'default listing returns all seeded postings', r);
    check(r.data.items.map((i: { id: number }) => i.id).join() === '5,4,3,2,1', 'default order is most recently first seen', r.data.items.map((i: { id: number }) => i.id));
    const one = r.data.items.find((i: { id: number }) => i.id === 1);
    check(one.company === 'Acme' && one.location === 'Remote' && one.postedAt === '2026-08-20' && one.state === 'pending', 'item carries company, latest non-empty location, posted label, state', one);
    check(r.data.items.find((i: { id: number }) => i.id === 2).postedAt === '2026-09-02', 'postedAt falls back to the first-seen date');
    check(r.data.items.find((i: { id: number }) => i.id === 5).company === 'Facts Co', 'company falls back to posting_facts when the posting has no company row');
    check(r.data.items.find((i: { id: number }) => i.id === 5).state === 'pending', 'a created posting is queued as pending');
  }

  {
    const p1 = (await get('/postings?limit=2&offset=0&sort=company')).body.data;
    const p2 = (await get('/postings?limit=2&offset=2&sort=company')).body.data;
    const p3 = (await get('/postings?limit=2&offset=4&sort=company')).body.data;
    const ids = [...p1.items, ...p2.items, ...p3.items].map((i: { id: number }) => i.id);
    check(p1.total === 5 && p1.limit === 2 && new Set(ids).size === 5 && ids.length === 5, 'pagination pages are disjoint and cover the total', ids);
    check(ids.join() === '1,2,5,4,3', 'sort=company orders by company (Acme, Facts Co, Zeta) then title', ids);
    const byTitle = (await get('/postings?sort=title&limit=1')).body.data.items[0];
    check(byTitle.title === 'Backend Engineer', 'sort=title orders by title', byTitle);
  }

  {
    const st = async (q: string) => (await get(`/postings?${q}`)).body.data;
    check((await st('state=pending')).total === 3, 'state=pending filters');
    check((await st('state=pending,processed')).total === 4, 'state accepts a comma list');
    check((await st('provider=ashby-api')).total === 2, 'provider filters');
    check((await st('company=acme')).total === 2, 'company filter is case-insensitive');
    check((await st('q=50%25_eng')).total === 1, 'q escapes LIKE wildcards (% and _ are literal)');
    const none = (await get('/postings?q=nothing-matches')).body;
    check(none.status === 'ok' && none.data.total === 0 && none.data.items.length === 0, 'a filter matching nothing is ok with total 0, not no_data', none);
  }

  // identity conflicts (Story #382): a recorded pair is visible from both postings, by the postings' own ids
  {
    await db.exec(`INSERT INTO posting_identity_conflicts (posting_low, posting_high, provider, identity_key, reason, evidence, detected_at) VALUES (1, 3, 'icims', 'icims:h:9', 'title_incompatible', '{"titles":{}}', ?)`, [now]);
    const a = (await get('/postings')).body.data.items;
    const by = (id: number) => a.find((i: { id: number }) => i.id === id);
    check(JSON.stringify(by(1).identityConflicts) === JSON.stringify([{ postingId: 3, provider: 'icims' }]) && JSON.stringify(by(3).identityConflicts) === JSON.stringify([{ postingId: 1, provider: 'icims' }]), 'a recorded conflict is listed on both postings, naming the other by its id', [by(1).identityConflicts, by(3).identityConflicts]);
    check([2, 4, 5].every((id) => by(id).identityConflicts.length === 0), 'postings without a conflict carry an empty list');
    const again = (await get('/postings')).body.data.items.map((i: { id: number }) => i.id).join();
    check(again === a.map((i: { id: number }) => i.id).join(), 'the posting id is the same on every read');
    const one = (await get('/postings?limit=1&offset=3')).body.data.items[0];
    check(Array.isArray(one.identityConflicts), 'a paged read carries the conflict list too');
  }

  {
    for (const bad of ['state=nope', 'state=unqueued', 'sort=nope', 'limit=0', 'limit=1001', 'limit=x', 'offset=-1']) {
      const r = await get(`/postings?${bad}`);
      check(r.code === 400 && r.body.status === 'error', `invalid ${bad} is a 400 error envelope`, r);
    }
  }

  // posting detail (GET /postings/:id): any queue state, conflicts, and applications linked only through posting_id
  {
    await db.exec(`INSERT INTO posting_facts (posting_id, modality, employment_type, description, extracted_at) VALUES (3, 'remote', 'full-time', 'Build things', ?)`, [now]);
    await db.exec(`INSERT INTO applications (id, pos, date, company, role, status, posting_id) VALUES (10, 1, '2026-10-01', 'Zeta', 'Platform Engineer', 'Evaluated', 3), (11, 2, '2026-10-01', 'Acme', 'Other', 'Evaluated', NULL)`);
    const d = (await get('/postings/3')).body;
    check(d.status === 'ok' && d.data.id === 3 && d.data.title === 'Platform Engineer' && d.data.company === 'Zeta' && d.data.url === 'https://a/3', 'GET /postings/:id returns the posting', d);
    check(JSON.stringify(d.data.identityConflicts) === JSON.stringify([{ postingId: 1, provider: 'icims' }]), 'the detail names the conflict counterpart by its id', d.data.identityConflicts);
    check(d.data.facts.modality === 'remote' && d.data.facts.description === 'Build things', 'the detail carries the latest facts', d.data.facts);
    check(JSON.stringify(d.data.applications) === JSON.stringify([{ n: 10, status: 'Evaluated' }]), 'the application appears only through applications.posting_id', d.data.applications);
    const expired = (await get('/postings/4')).body;
    check(expired.status === 'ok' && expired.data.state === 'expired' && expired.data.applications.length === 0 && expired.data.facts.description === null, 'an expired posting is readable; no link and no facts means empty, not invented', expired);
    const miss = await get('/postings/9999');
    check(miss.code === 404 && miss.body.status === 'no_data', 'an unknown id is a 404 no_data', miss);
    for (const bad of ['0', 'abc', '1.5', '-1']) {
      const r = await get(`/postings/${bad}`);
      check(r.code === 400 && r.body.status === 'error', `invalid id ${bad} is a 400 error envelope`, r);
    }
    check((await get('/postings/summary')).body.status === 'ok', '/postings/summary still resolves before :id');
  }

  // enrichment state (Taiga Issues #391/#392): a missing description is told apart by what actually happened
  {
    const ev = (postingId: number, outcome: string, status: string) =>
      db.exec(`INSERT INTO posting_enrichment_events (intake_id, link_index, origin, outcome, resolution_status, posting_id, source_id, canonical_url, created_at) VALUES (1, ?, 'email', ?, ?, ?, ?, 'https://a/x', ?)`, [postingId, outcome, status, postingId, postingId, now]);
    await ev(5, 'created', 'skipped:tracking_link');
    await ev(4, 'blocked', 'http_403');
    await ev(4, 'duplicate', 'http_403');
    await ev(2, 'created', 'unresolved:timeout');
    await ev(1, 'blocked', 'http_200_loginwall_kept_raw');
    await ev(1, 'duplicate', 'http_200_loginwall_kept_raw');
    const state = async (id: number) => (await get(`/postings/${id}`)).body.data.enrichment;
    const t = await state(5);
    check(t.state === 'not_attempted' && t.urlKind === 'tracking', 'a tracking link is not_attempted and urlKind tracking, never "source had none"', t);
    const b = await state(4);
    check(b.state === 'blocked' && b.urlKind === 'direct' && b.resolutionStatus === 'http_403', 'a 403 stays blocked across the retry duplicate event', b);
    check((await state(2)).state === 'failed', 'an unresolved link is failed');
    check((await state(1)).state === 'blocked', 'a login wall answer stays blocked even when the latest event is a duplicate');
    await db.exec(`UPDATE posting_facts SET description = ? WHERE posting_id = 3`, ['Build things. '.repeat(30)]);
    check((await state(3)).state === 'described' && (await state(3)).urlKind === 'direct', 'a posting with no event and a description is described');
    await db.exec(`UPDATE posting_facts SET description = 'Build things' WHERE posting_id = 3`);
    await db.exec(`INSERT INTO postings (id, company_id, title, queue_state, created_at, updated_at) VALUES (6, NULL, 'Bare', 'pending', ?, ?)`, [now, now]);
    await db.exec(`INSERT INTO posting_sources (posting_id, provider, canonical_url, first_seen_at, last_seen_at) VALUES (6, 'x', 'https://a/6', ?, ?)`, [now, now]);
    check((await state(6)).state === 'no_description', 'no enrichment event and no description is no_description, not a claim about the source');
    check((await state(3)).state !== 'described', 'a teaser-length description (shorter than the guard minimum) is not described');
    await db.exec(`UPDATE posting_facts SET description = ? WHERE posting_id = 3`, ['Build things. '.repeat(30)]);
    check((await state(3)).state === 'described', 'a posting with a full description is described');
    const dup = await get('/postings/5');
    check(dup.body.data.url === 'https://a/5' && dup.body.data.id === 5, 'reading the state never changes the stored url or the posting id', dup.body.data);
  }

  // The Inbox only lists postings with good information: a posting held by the retrieval queue (waiting for a retry,
  // unverifiable, mismatch, kept expired) is not Inbox material, but stays readable by id (Story #495).
  {
    const before = (await get('/postings?state=pending')).body.data.total;
    const sumBefore = (await get('/postings/summary')).body.data.byState.pending;
    await db.exec(`INSERT INTO retrieval_retries (posting_id, provider, status, failure_class, reason, attempt_count, first_attempt_at, next_retry_at, created_at, updated_at)
                VALUES (2, 'a', 'pending', 'rate_limited', 'http_429', 1, ?, ?, ?, ?)`, [now, now, now, now]);
    const list = (await get('/postings?state=pending')).body.data;
    check(list.total === before - 1 && !list.items.some((i: { id: number }) => i.id === 2), 'a posting held by the retrieval queue leaves the Inbox list', list.total);
    check((await get('/postings/summary')).body.data.byState.pending === sumBefore - 1, 'and the Inbox count');
    check((await get('/postings/2')).body.data?.id === 2, 'but it stays readable by id (posting page, Rate Limit views)');
    await db.exec('DELETE FROM retrieval_retries WHERE posting_id = 2');
    check((await get('/postings?state=pending')).body.data.total === before, 'a resolved retrieval returns it to the Inbox');
  }

  // A posting that never passed verification is not Inbox material even when nothing holds it in the queue (Story #451).
  {
    const before = (await get('/postings?state=pending')).body.data.total;
    await db.exec('DELETE FROM liveness_events WHERE posting_id = 2');
    const list = (await get('/postings?state=pending')).body.data;
    check(list.total === before - 1 && !list.items.some((i: { id: number }) => i.id === 2), 'an unverified posting is not in the Inbox list', list.total);
    check((await get('/postings/2')).body.data?.id === 2, 'and it stays readable by id');
    await db.exec(`INSERT INTO liveness_events (posting_id, result, code, reason, checked_at) VALUES (2, 'active', 'retrieval_verified', 'seed', ?)`, [now]);
    check((await get('/postings?state=pending')).body.data.total === before, 'a verified retrieval puts it in the Inbox');
  }

  // An empty Inbox is not an empty store: while everyone is re-evaluated nothing is verified, and that is a normal answer.
  {
    const saved = await db.query<{ posting_id: number; result: string; code: string; reason: string; checked_at: string }>("SELECT posting_id, result, code, reason, checked_at FROM liveness_events");
    await db.exec('DELETE FROM liveness_events');
    const list = (await get('/postings')).body;
    const sum = (await get('/postings/summary')).body;
    check(list.status === 'ok' && list.data.total === 0 && sum.status === 'ok' && sum.data.total === 0, 'an Inbox with no verified posting is ok with total 0, not no_data', { list: list.status, sum: sum.status });
    for (const e of saved) await db.exec('INSERT INTO liveness_events (posting_id, result, code, reason, checked_at) VALUES (?, ?, ?, ?, ?)', [e.posting_id, e.result, e.code, e.reason, e.checked_at]);
  }

  // store unreadable -> honest error envelope
  {
    await db.exec('ALTER TABLE posting_facts RENAME TO posting_facts_unreadable');
    const r = (await get('/postings')).body;
    check(r.status === 'error' && typeof r.reason === 'string', 'unreadable store returns an error envelope, not ok/no_data', r);
    const s = (await get('/postings/summary')).body;
    check(s.status === 'error', 'summary on an unreadable store returns an error envelope', s);
  }
} finally {
  await app.close();
  resetDbForTests();
  if (priorScopeDb === undefined) delete process.env.SCOPE_DB; else process.env.SCOPE_DB = priorScopeDb;
  releaseSandbox(sandbox);
}
