// tests/gmail/gmail-digest-section-heading.test.ts — Taiga SCOPE Story #487 / Issue #486. A LinkedIn digest section
// ("New jobs from your other alerts" + the alert's name) printed in front of its first job must never become that job's
// title and company. Found by replaying stored envelopes: stored posting #5143 carried the section heading as its title.
import { pass, fail, ROOT } from '../helpers.mjs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const check = (ok: boolean, what: string, detail?: unknown) => (ok ? pass(what) : fail(`${what}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`));
const { parseViewJobBlocks } = await import(pathToFileURL(join(ROOT, 'src/extraction-adapters/digest-blocks.ts')).href);

const U = (id: string) => `https://www.linkedin.com/comm/jobs/view/${id}/?trackingId=x`;
const body = [
  'Your job alert for advisor in United States',
  'Financial Advisor - North Haverbrook, IL', 'TD', 'North Haverbrook, IL', '', 'This company is actively hiring', `View job: ${U('1')}`,
  '', '---------------------------------------------------------', '',
  'New jobs from your other alerts', '            ',
  '<strong class="font-bold" style="font-weight: 600;">senior data engineer</strong> jobs in United States', '        ',
  'Senior Data Engineer', 'Float.com', 'New York, NY', '$175K-$175K / year', `View job: ${U('2')}`,
  '', '---------------------------------------------------------', '  ', '        ',
  'Senior Data Platform Engineer', 'SS&C Technologies', 'Illinois, United States', '', 'This company is actively hiring', `View job: ${U('3')}`,
].join('\r\n');

try {
  console.log('\nDigest section heading (Issue #486)');
  const blocks = parseViewJobBlocks(body);
  check(blocks.get(U('1'))?.title === 'Financial Advisor - North Haverbrook, IL' && blocks.get(U('1'))?.company === 'TD', 'a plain block keeps its title and company', blocks.get(U('1')));
  const first = blocks.get(U('2'));
  check(first?.title === 'Senior Data Engineer' && first?.company === 'Float.com' && first?.location === 'New York, NY', 'the first job under a section heading is read from its own lines, not from the heading and the alert name', first);
  check(!/New jobs from your other alerts|<strong/.test(JSON.stringify([...blocks.values()])), 'no block carries the heading or the alert-name markup');
  check(blocks.get(U('3'))?.title === 'Senior Data Platform Engineer' && blocks.get(U('3'))?.company === 'SS&C Technologies', 'the job after the section start is unchanged', blocks.get(U('3')));
  const onlyHeading = parseViewJobBlocks(['New jobs from your other alerts', 'senior data engineer jobs in United States', `View job: ${U('4')}`].join('\n'));
  check(!onlyHeading.has(U('4')), 'heading lines alone never make a block (no title/company is invented)', [...onlyHeading.entries()]);
} catch (e) {
  fail(`unexpected exception: ${(e as Error).stack}`);
}
