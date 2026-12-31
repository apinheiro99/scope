import { test } from 'node:test';
import assert from 'node:assert/strict';
import provider from '../providers/ukg.ts';

const board = 'https://recruiting.ultipro.com/ACM1000/JobBoard/00000000-0000-0000-0000-000000000000';
const job = { Id: 'j1', Title: 'Tech', PostedDate: '2026-12-16T21:22:19Z', BriefDescription: 'Fix things', Locations: [{ Address: { City: 'Perrysburg', State: { Code: 'OH' }, Country: { Code: 'USA' } } }] };

test('ukg pages the board search and maps each opportunity', async () => {
  const skips: number[] = [];
  const ctx = {
    fetchJson: async (_url: string, opts: any) => {
      skips.push(JSON.parse(opts.body).opportunitySearch.Skip);
      return { totalCount: 51, opportunities: [job] };
    },
  };
  const jobs = await provider.fetch({ name: 'Acme', careers_url: board }, ctx);
  assert.deepEqual(skips, [0, 50]);
  assert.deepEqual(jobs[0], { title: 'Tech', url: `${board}/OpportunityDetail?opportunityId=j1`, company: 'Acme', location: 'Perrysburg, OH, USA', postedAt: Date.parse(job.PostedDate), description: 'Fix things' });
  assert.equal(provider.detect({ careers_url: 'https://example.com' }), null);
});
