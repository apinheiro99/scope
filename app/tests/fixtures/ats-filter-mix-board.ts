// tests/fixtures/ats-filter-mix-board.ts — recorded provider responses for the ATS filter-mix
// characterization (Taiga SCOPE Story #192 / Task #214, Epic #186). A local-parser script (no
// network); `--board <name>` picks the response. local-parser keeps only title, url, company
// and location, so this fixture exercises the title, location, blacklist and dedup filters, not
// the date/content/salary ones (those are covered by tests/scan-*-filters tests on the pure
// filter builders). Do not "improve" the data:
// tests/fixtures/golden/ats-filter-mix-replay.json pins what scan.ts does with it, so the
// move to the intake queue (Task #215) can be proven behavior-preserving.
const board: string = process.argv[process.argv.indexOf("--board") + 1];
const boards: Record<string, { title: string; url: string; company: string; location: string }[]> = {
  mix: [
    { title: 'Strategic Finance Lead', url: 'https://boards.example.com/mix/1001', company: 'Mix Co', location: 'Remote' },
    { title: 'Strategic Finance Intern', url: 'https://boards.example.com/mix/1002', company: 'Mix Co', location: 'Remote' },
    { title: 'Strategic Finance Analyst', url: 'https://boards.example.com/mix/1003', company: 'Mix Co', location: 'Berlin, Germany' },
    { title: 'Strategic Finance Manager', url: 'https://boards.example.com/mix/1004', company: 'Mix Co', location: 'Remote' },
    { title: 'Strategic Finance Director', url: 'https://boards.example.com/mix/1005', company: 'Mix Co', location: 'Remote' },
    { title: 'Strategic Finance Lead', url: 'https://boards.example.com/mix/1001?utm_source=feed', company: 'Mix Co', location: 'Remote' },
    { title: 'Strategic Finance Lead', url: 'https://boards.example.com/mix/1006', company: 'Mix Co', location: 'Remote' },
    { title: 'Strategic Finance Partner', url: 'https://boards.example.com/mix/1007', company: 'Mix Co', location: 'Austin, TX' },
    { title: 'Warehouse Associate', url: 'https://boards.example.com/mix/1008', company: 'Mix Co', location: 'Remote' },
  ],
  blocked: [
    { title: 'Strategic Finance Lead', url: 'https://boards.example.com/blocked/2001', company: 'Blocked Corp', location: 'Remote' },
  ],
  empty: [],
};

if (board === 'broken') {
  console.error('parser crashed on purpose');
  process.exit(1);
}
console.log(JSON.stringify(boards[board] ?? []));
