import { DbDriver } from "../src/db/driver.ts";
// tests/scan-history-store.test.mjs — regression tests for
// lib/scan-history-store.mjs (PostgreSQL-backed replacement for
// data/scan-history.tsv, ADR-0007 in Atlas).
//
// Proves the strangler-fig contract: renderTsvText(db) after appendRows()
// must byte-match what a hand-written TSV blob with the same rows would
// look like, so swapping a consumer's file read for renderTsvText() is a
// behavior-preserving change with zero edits to that consumer's own parsing.
import { pass, fail } from './helpers.mjs';
import { TSV_COLUMNS, appendRows, countRows, renderTsvText, parseTsvText, } from '../lib/scan-history-store.mjs';

function freshDb() { return new DbDriver(':memory:'); }
// ---------------------------------------------------------------------------
// Round trip: TSV text -> parseTsvText -> appendRows -> renderTsvText -> back
// ---------------------------------------------------------------------------
{
    const original = [
        'url\tfirst_seen\tportal\ttitle\tcompany\tstatus\tlocation\tfingerprint\tposted_at\ttrust_score\ttrust_flags\tnormalized_company',
        'https://example.com/job/1\t2026-08-02\tgreenhouse\tSenior Engineer\tAcme\tadded\tRemote\tabc123\t2026-08-01\t\t\tacme',
        'https://example.com/job/2\t2026-08-03\tlever\tStaff Researcher\tBeta Corp\tadded\tNYC\tdef456\t2026-08-02\t\t\tbeta corp',
    ].join('\n') + '\n';
    const db = await freshDb();
    const parsed = parseTsvText(original);
    if (parsed.length === 2 && parsed[0].url === 'https://example.com/job/1') {
        pass('parseTsvText extracts rows positionally, skipping the header');
    }
    else {
        fail(`parseTsvText produced unexpected rows: ${JSON.stringify(parsed)}`);
    }
    await appendRows(db, parsed);
    if (await countRows(db) === 2)
        pass('appendRows inserts exactly the parsed row count');
    else
        fail(`expected 2 rows, got ${await countRows(db)}`);
    const rendered = await renderTsvText(db);
    if (rendered === original)
        pass('renderTsvText reproduces the original TSV byte-for-byte');
    else
        fail(`round trip mismatch:\n--- original ---\n${original}\n--- rendered ---\n${rendered}`);
}
// ---------------------------------------------------------------------------
// Tolerant of short/legacy rows (missing trailing columns) — same tolerance
// documented in AGENTS.md for the TSV this replaces.
// ---------------------------------------------------------------------------
{
    const db = await freshDb();
    const legacyText = [
        TSV_COLUMNS.join('\t'),
        'https://example.com/job/legacy\t2025-01-01\tgreenhouse\tOld Role\tOldCo\tadded\tRemote', // only 7 of 12 columns
    ].join('\n') + '\n';
    const rows = parseTsvText(legacyText);
    await appendRows(db, rows);
    const rendered = await renderTsvText(db);
    if (rendered.includes('https://example.com/job/legacy') && await countRows(db) === 1) {
        pass('a short/legacy row (missing trailing columns) migrates without error, defaulting to empty strings');
    }
    else {
        fail(`legacy row handling failed: ${rendered}`);
    }
}
// ---------------------------------------------------------------------------
// Append-only, insertion order preserved (readers rely on chronological order)
// ---------------------------------------------------------------------------
{
    const db = await freshDb();
    await appendRows(db, [
        { url: 'https://example.com/a', first_seen: '2026-01-01' },
        { url: 'https://example.com/b', first_seen: '2026-01-02' },
    ]);
    await appendRows(db, [{ url: 'https://example.com/c', first_seen: '2026-01-03' }]);
    const rendered = await renderTsvText(db);
    const urls = rendered.split('\n').slice(1, -1).map(l => l.split('\t')[0]);
    if (JSON.stringify(urls) === JSON.stringify(['https://example.com/a', 'https://example.com/b', 'https://example.com/c'])) {
        pass('insertion order is preserved across multiple appendRows calls');
    }
    else {
        fail(`order not preserved: ${JSON.stringify(urls)}`);
    }
}
// ---------------------------------------------------------------------------
// Required fields validated; never silently drops a row
// ---------------------------------------------------------------------------
{
    const db = await freshDb();
    let threw = false;
    try {
        await appendRows(db, [{ first_seen: '2026-01-01' }]);
    }
    catch {
        threw = true;
    }
    if (threw && await countRows(db) === 0)
        pass('appendRows rejects a row with no url and inserts nothing (transactional)');
    else
        fail('appendRows accepted a row missing url, or partially committed');
}
// ---------------------------------------------------------------------------
// Real-data equivalence: the actual data/scan-history.tsv (501 rows at the
// time this suite was written) migrates with zero loss. Skips gracefully if
// the file is absent (fresh clone before any scan has run).
// ---------------------------------------------------------------------------
{
    const { existsSync, readFileSync } = await import('fs');
    const path = 'data/scan-history.tsv';
    if (existsSync(path)) {
        const text = readFileSync(path, 'utf-8');
        const expectedDataLines = text.split('\n').filter(l => l.trim().length > 0).length - 1;
        const db = await freshDb();
        await appendRows(db, parseTsvText(text));
        if (await countRows(db) === expectedDataLines) {
            pass(`real data/scan-history.tsv migrates with exact row-count equivalence (${expectedDataLines} rows)`);
        }
        else {
            fail(`real-data migration lost/gained rows: expected ${expectedDataLines}, got ${await countRows(db)}`);
        }
    }
    else {
        pass('data/scan-history.tsv absent in this checkout — equivalence check skipped (nothing to migrate yet)');
    }
}
