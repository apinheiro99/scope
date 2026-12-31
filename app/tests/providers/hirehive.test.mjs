import provider, { parseHireHiveResponse } from '../../providers/hirehive.mjs';
import { pass, fail } from '../helpers.mjs';
const check = (ok, what) => ok ? pass(what) : fail(what);

const entry = { name: 'Acme', careers_url: 'https://acme.hirehive.com/jobs' };
check(provider.detect(entry)?.url === 'https://acme.hirehive.com/api/v2/jobs', 'HireHive detects a tenant and derives the public jobs API');
check(provider.detect({ name: 'Vendor', careers_url: 'https://app.hirehive.com/' }) === null, 'HireHive rejects vendor service subdomains');
const jobs = parseHireHiveResponse({ items: [{ title: 'Engineer', hosted_url: 'https://acme.hirehive.com/engineer-123', location: 'Miami', published_date: '2026-11-30T00:00:00Z', description: { text: 'Build systems' } }] }, 'Acme');
check(jobs.length === 1 && jobs[0].title === 'Engineer' && jobs[0].location === 'Miami' && jobs[0].description === 'Build systems', 'HireHive maps the documented API envelope through json_api');
