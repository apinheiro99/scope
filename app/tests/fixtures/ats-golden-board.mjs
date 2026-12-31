// tests/fixtures/ats-golden-board.mjs — recorded provider response for the ATS golden
// replay (Taiga SCOPE Story #187 / Task #200). A local-parser board (no network) that
// emits one fixed list: matching roles, a title the filter rejects, a tracking-param
// duplicate URL and a same-company/same-role city variant. Do not "improve" the data:
// tests/fixtures/golden/ats-scan-replay.json pins what scan.ts does with it today.
console.log(JSON.stringify([
  { title: 'Strategic Finance Manager', url: 'https://boards.example.com/golden/2001', company: 'Golden Defense', location: 'Costa Mesa, CA' },
  { title: 'Strategic Finance Manager', url: 'https://boards.example.com/golden/2002', company: 'Golden Defense', location: 'Washington, DC' },
  { title: 'Strategic Finance Analyst', url: 'https://boards.example.com/golden/2003?utm_source=feed', company: 'Golden Defense', location: 'Remote' },
  { title: 'Strategic Finance Analyst', url: 'https://boards.example.com/golden/2003', company: 'Golden Defense', location: 'Remote' },
  { title: 'Warehouse Associate', url: 'https://boards.example.com/golden/2004', company: 'Golden Defense', location: 'Remote' },
  { title: 'Director, Strategic Finance', url: 'https://boards.example.com/golden/2005', company: 'Golden Defense', location: 'Huntsville, AL' },
]));
