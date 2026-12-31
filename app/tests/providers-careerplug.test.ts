import { test } from 'node:test';
import assert from 'node:assert/strict';
import provider, { parseCareerPlugList } from '../providers/careerplug.ts';

const html = `<a aria-label="Bartender" href="/jobs/12"><span class="name">Bartender</span><div><span class='job-row-title'>Location:</span>
 AR-Little Rock </div></a>`;

test('careerplug detects an account and maps the list', () => {
  assert.equal(provider.detect({ careers_url: 'https://acme.careerplug.com/jobs' })?.url, 'https://acme.careerplug.com/jobs');
  assert.equal(provider.detect({ careers_url: 'https://www.careerplug.com' }), null);
  assert.deepEqual(parseCareerPlugList(html, 'Acme', 'https://acme.careerplug.com'), [{ title: 'Bartender', url: 'https://acme.careerplug.com/jobs/12', company: 'Acme', location: 'AR-Little Rock' }]);
});
