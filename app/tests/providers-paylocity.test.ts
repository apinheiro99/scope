import { test } from 'node:test';
import assert from 'node:assert/strict';
import provider, { parsePaylocityBoard } from '../providers/paylocity.ts';

const board = 'https://recruiting.paylocity.com/Recruiting/Jobs/All/00000000-0000-0000-0000-000000000000';
const page = `<script>window.pageData = ${JSON.stringify({ Jobs: [
  { JobId: 1, JobTitle: 'Fitter', PublishedDate: '2026-12-23T18:04:25-06:00', JobLocation: { City: 'Bakersfield', State: 'CA', Country: 'USA' }, IsRemote: false, IsInternal: false },
  { JobId: 2, JobTitle: 'Internal only', IsInternal: true },
] })};\n</script>`;

test('paylocity detects a board URL and maps its public jobs', () => {
  assert.equal(provider.detect({ careers_url: `${board}/Acme` })?.url, board);
  assert.equal(provider.detect({ careers_url: 'https://example.com' }), null);
  assert.deepEqual(parsePaylocityBoard(page, 'Acme'), [{
    title: 'Fitter', url: 'https://recruiting.paylocity.com/Recruiting/Jobs/Details/1', company: 'Acme',
    location: 'Bakersfield, CA, USA', postedAt: Date.parse('2026-12-23T18:04:25-06:00'),
  }]);
});

test('paylocity reads the board of a job link from the job page', async () => {
  const job = 'https://recruiting.paylocity.com/recruiting/jobs/Details/1/Acme/Fitter';
  const fetchText = async () => `<a href="/recruiting/jobs/All/00000000-0000-0000-0000-000000000000/Acme">All Jobs</a>`;
  assert.equal(await provider.boardOfPosting(job, { fetchText }), board);
  assert.equal(await provider.boardOfPosting('https://example.com/jobs/1', { fetchText }), null);
});
