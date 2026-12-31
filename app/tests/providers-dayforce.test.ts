import { test } from 'node:test';
import assert from 'node:assert/strict';
import provider, { parseDayforceSearch } from '../providers/dayforce.ts';

test('dayforce detects a board and maps a posting', () => {
  assert.equal(provider.detect({ careers_url: 'https://jobs.dayforcehcm.com/en-US/acme/CAREERS' })?.url, 'https://jobs.dayforcehcm.com/en-US/acme/CAREERS');
  assert.equal(provider.detect({ careers_url: 'https://example.com' }), null);
  const [job] = parseDayforceSearch({ jobPostings: [{ jobPostingId: 7, jobTitle: 'Officer', jobDescription: '<p>Patrol.</p>', postingStartTimestampUTC: '2026-12-23T09:00:00+00:00', postingLocations: [{ cityName: 'Lafayette', stateCode: 'CO', isoCountryCode: 'US' }] }] }, 'Acme', 'acme', 'CAREERS');
  assert.deepEqual(job, { title: 'Officer', url: 'https://jobs.dayforcehcm.com/en-US/acme/CAREERS/jobs/7', company: 'Acme', location: 'Lafayette, CO, US', postedAt: Date.parse('2026-12-23T09:00:00Z'), description: 'Patrol.' });
});
