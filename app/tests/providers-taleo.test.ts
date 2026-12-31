import { test } from 'node:test';
import assert from 'node:assert/strict';
import provider, { parseTaleoList } from '../providers/taleo.ts';

const board = 'https://phe.tbe.taleo.net/phe03/ats/careers/v2/searchResults?org=ACME&cws=1';
const row = `<h4 class="oracletaleocwsv2-head-title"><a href="https://phe.tbe.taleo.net/phe03/ats/careers/v2/viewRequisition?org=ACME&amp;cws=1&amp;rid=5" class="viewJobLink">Director &ndash; IT</a></h4>
<div tabindex="0" >IT</div>
<div tabindex="0" >Headquarters</div>
</div>
<!--/.accordion-head-info -->`;
const picker = (...labels: string[]) => `<select class="form-select orderbyPicker">${labels.map((l, i) => `<option value="${i}">${l}</option>`).join('')}</select>`;

test('taleo detects a board and maps the list, location by its column label', () => {
  assert.equal(provider.detect({ careers_url: board })?.url, board);
  assert.equal(provider.detect({ careers_url: 'https://example.com' }), null);
  const [job] = parseTaleoList(picker('Title', 'Department', 'Location') + row, 'Acme');
  assert.equal(job.url, 'https://phe.tbe.taleo.net/phe03/ats/careers/v2/viewRequisition?org=ACME&cws=1&rid=5');
  assert.equal(job.location, 'Headquarters');
  assert.match(job.title, /^Director . IT$/);
});

test('taleo reads the location from the column the tenant labels so, and none when there is no such column', () => {
  assert.equal(parseTaleoList(picker('Title', 'Location', 'Department') + row, 'Acme')[0].location, 'IT');
  assert.equal(parseTaleoList(picker('Title', 'Department', 'Closing Date') + row, 'Acme')[0].location, '');
});

test('taleo keeps the first page column labels for the scrolled pages', async () => {
  const next = `<a href="${board}&amp;next=1" class="jscroll-next"></a>`;
  const pages = [picker('Title', 'Location', 'Department') + row + next, row.replace('rid=5', 'rid=6')];
  const fetchResponse = async () => new Response(pages.shift(), { status: 200 });
  const jobs = await provider.fetch({ name: 'Acme', careers_url: board }, { fetchResponse });
  assert.deepEqual(jobs.map((j) => j.location), ['IT', 'IT']);
});

test('taleo names the board of a job link', () => {
  const job = 'https://phe.tbe.taleo.net/phe03/ats/careers/v2/viewRequisition?org=ACME&cws=1&rid=5';
  assert.equal(provider.detect({ careers_url: job })?.url, board);
});
