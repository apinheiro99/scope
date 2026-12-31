// tests/scan-registry-merge.test.ts — Taiga SCOPE Issue #514: enabled registry sources are merged into the portals.yml list
// without being shadowed by a same-name websearch-only entry. Pure function, no database, no network.
import { pass, fail } from './helpers.mjs';
import { mergeRegistrySources } from '../src/scan/legacy-scan.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const src = (id: number, companyName: string, provider = 'greenhouse', endpoint: string | null = `https://api.example/${id}`) => ({ id, companyName, provider, endpoint, careersUrl: null });

const companies: Record<string, unknown>[] = [
  { name: 'Citi', careers_url: 'https://jobs.citi.com', scan_method: 'websearch' },
  { name: 'Plaid', api: 'https://api.ashbyhq.com/plaid', provider: 'ashby' },
];
mergeRegistrySources(companies as never, [src(187, 'citi', 'workday'), src(58, 'plaid', 'ashby', 'https://registry/plaid'), src(9, 'Acme'), src(10, 'Ghost', 'unknown'), src(11, 'NoEndpoint', 'lever', null)]);

const citi = companies.find((c) => c.name === 'Citi')!;
check(citi.provider === 'workday' && citi.api === 'https://api.example/187' && citi._sourceRegistryId === 187 && citi.scan_method === 'websearch',
  'a websearch-only portals.yml entry is completed with the registry provider, so the enabled source scans');
const plaid = companies.find((c) => c.name === 'Plaid')!;
check(plaid.api === 'https://api.ashbyhq.com/plaid' && plaid._sourceRegistryId === undefined, 'a portals.yml entry that already has an api keeps winning');
check(companies.some((c) => c.name === 'Acme' && c._sourceRegistryId === 9), 'a source with no portals.yml entry is appended');
check(!companies.some((c) => c.name === 'Ghost' || c.name === 'NoEndpoint'), 'a source with no provider or no endpoint is skipped');
check(companies.length === 3, 'no duplicate entry is created');
