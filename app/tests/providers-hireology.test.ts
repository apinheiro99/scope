import { test } from 'node:test';
import assert from 'node:assert/strict';
import provider, { parseHireologyJobs } from '../providers/hireology.ts';

test('hireology detects a tenant and maps a job with its description', () => {
  assert.equal(provider.detect({ careers_url: 'https://careers.hireology.com/acme/' })?.url, 'https://api.hireology.com/v2/public/careers/acme');
  const url = 'https://careers.hireology.com/acme/1/description';
  const [job] = parseHireologyJobs({ count: 1, data: [{ name: 'Sales', created_at: '2026-11-26T21:49:45Z', job_description: '<h2>Sales</h2><p>Sell cars.</p>', locations: [{ city: 'Bismarck', state: 'ND' }], remote: false, career_site_url: url }] }, 'Acme');
  assert.deepEqual([job.title, job.url, job.location, job.postedAt], ['Sales', url, 'Bismarck, ND', Date.parse('2026-11-26T21:49:45Z')]);
  assert.match(job.description, /Sell cars\./);
});
