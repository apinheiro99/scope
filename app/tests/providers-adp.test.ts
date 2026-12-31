import { test } from 'node:test';
import assert from 'node:assert/strict';
import provider from '../providers/adp.ts';

const board = 'https://workforcenow.adp.com/mascsr/default/mdf/recruitment/recruitment.html?cid=abc&ccId=1_1';
const row = { requisitionTitle: 'Planner', postDate: '2026-12-23T20:10:00Z', requisitionLocations: [{ nameCode: { shortName: ' Allegany, NY, US' } }], customFieldGroup: { stringFields: [{ nameCode: { codeValue: 'ExternalJobID' }, stringValue: '9' }] } };

test('adp reads the career centre listing with a 1-based offset', async () => {
  const urls: string[] = [];
  const jobs = await provider.fetch({ name: 'Acme', careers_url: board }, { fetchJson: async (url: string) => (urls.push(url), { meta: { totalNumber: 1 }, jobRequisitions: [row] }) });
  assert.match(urls[0], /\$skip=1$/);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].location, 'Allegany, NY, US');
  assert.match(jobs[0].url, /cid=abc&ccId=1_1&lang=en_US&jobId=9$/);
  assert.equal(provider.detect({ careers_url: 'https://example.com/?cid=1' }), null);
});
