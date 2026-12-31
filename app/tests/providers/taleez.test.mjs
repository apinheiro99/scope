import provider, { parseTaleezResponse } from '../../providers/taleez.mjs';
import { pass, fail } from '../helpers.mjs';
const check = (ok, what) => ok ? pass(what) : fail(what);

const entry = { name: 'Acme', careers_url: 'https://acme.taleez.com/jobs' };
check(provider.detect(entry)?.url === 'https://acme.taleez.com/api/careez', 'Taleez detects a tenant and derives /api/careez');
check(provider.detect({ name: 'Vendor', careers_url: 'https://api.taleez.com/' }) === null, 'Taleez rejects vendor service subdomains');
const jobs = parseTaleezResponse({ jobs: [{ label: 'Engineer', slug: 'senior engineer', creationDate: 1795996800000, location: { city: 'Paris', region: 'IDF', country: 'FR' }, remote: true }] }, 'Acme');
check(jobs.length === 1 && jobs[0].url === 'https://taleez.com/apply/senior%20engineer' && jobs[0].location === 'Paris, Remote', 'Taleez maps title/url/location through json_api');
