import { test } from 'node:test';
import assert from 'node:assert/strict';
import adp from '../providers/adp.ts';
import careerplug from '../providers/careerplug.ts';
import dayforce from '../providers/dayforce.ts';
import hireology from '../providers/hireology.ts';
import jazzhr from '../providers/jazzhr.ts';
import neogov from '../providers/neogov.ts';
import paylocity from '../providers/paylocity.ts';
import taleo from '../providers/taleo.ts';
import ukg from '../providers/ukg.ts';

// ATS Source Discovery stores detect()'s URL as the source endpoint and passes it back as `entry.api`: the provider must read it.
const boards: [{ id: string; detect(entry: any): { url: string } | null }, string][] = [
  [adp, 'https://workforcenow.adp.com/mascsr/default/mdf/recruitment/recruitment.html?cid=abc-1&ccId=19000101_000001'],
  [careerplug, 'https://acme.careerplug.com/jobs'],
  [dayforce, 'https://jobs.dayforcehcm.com/en-US/acme/CANDIDATEPORTAL'],
  [hireology, 'https://careers.hireology.com/acme'],
  [jazzhr, 'https://acme.applytojob.com/apply'],
  [neogov, 'https://www.governmentjobs.com/careers/acme'],
  [paylocity, 'https://recruiting.paylocity.com/recruiting/jobs/All/0b1c2d3e-0000-1111-2222-333344445555/Acme'],
  [taleo, 'https://ch.tbe.taleo.net/ch03/ats/careers/v2/searchResults?org=ACME&cws=37'],
  [ukg, 'https://recruiting2.ultipro.com/ACM1000ACME/JobBoard/0b1c2d3e-0000-1111-2222-333344445555'],
];

for (const [provider, careersUrl] of boards) {
  test(`${provider.id} accepts its own detected endpoint as the board`, () => {
    const endpoint = provider.detect({ careers_url: careersUrl })?.url;
    assert.ok(endpoint);
    assert.equal(provider.detect({ api: endpoint })?.url, endpoint);
  });
}
