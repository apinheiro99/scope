import { test } from 'node:test';
import assert from 'node:assert/strict';
import provider, { parseNeogovFeed } from '../providers/neogov.ts';

const feed = `<rss><channel><item xmlns:joblisting="x"><link>https://www.governmentjobs.com/careers/acme/jobs/1-0</link><title>Clerk &amp; Aide</title>
<description>&lt;p&gt;File things.&lt;/p&gt;</description><pubDate>Mon, 21 Dec 2026 23:38:24 GMT</pubDate><joblisting:location>1 Main St, Baraboo</joblisting:location></item></channel></rss>`;

test('neogov reads the agency feed', () => {
  assert.equal(provider.detect({ careers_url: 'https://www.governmentjobs.com/careers/acme' })?.url, 'https://www.governmentjobs.com/SearchEngine/JobsFeed?agency=acme');
  assert.deepEqual(parseNeogovFeed(feed, 'Acme'), [{ title: 'Clerk & Aide', url: 'https://www.governmentjobs.com/careers/acme/jobs/1-0', company: 'Acme', location: '1 Main St, Baraboo', postedAt: Date.parse('2026-12-21T23:38:24Z'), description: 'File things.' }]);
  assert.throws(() => parseNeogovFeed('<html>', 'Acme'));
});
