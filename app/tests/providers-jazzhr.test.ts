import { test } from 'node:test';
import assert from 'node:assert/strict';
import provider, { parseJazzHrBoard } from '../providers/jazzhr.ts';
import { extractPageFields } from '../src/retrieval-page-fields.ts';

const row = `<tr id="row_job_1" class="resumator_even_row"><td><a class="job_title_link" href="/apply/jobs/details/abc123?&">R&amp;D Lead</a><br /><span class="resumator_department"></span></td>
<td>
  Remote </td></tr>`;

test('jazzhr detects a tenant and maps the job table', () => {
  assert.equal(provider.detect({ careers_url: 'https://acme.applytojob.com/apply' })?.url, 'https://acme.applytojob.com/apply/jobs');
  assert.equal(provider.detect({ careers_url: 'https://applytojob.com.evil.example' }), null);
  assert.deepEqual(parseJazzHrBoard(row, 'Acme', 'https://acme.applytojob.com'), [
    { title: 'R&D Lead', url: 'https://acme.applytojob.com/apply/abc123', company: 'Acme', location: 'Remote' },
  ]);
});

test('the JazzHR job page description section is recognised', () => {
  const body = 'Lead the research team. '.repeat(20);
  assert.equal(extractPageFields(`<div class='description' id="job-description"><p>${body}</p></div>`).section, body.trim());
});
