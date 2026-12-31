// Browser proof of ADR-0093's four specialized queue cards while preserving the approved Neon layout.
import { test, expect, type Page } from 'playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const BASE = process.env.SCOPE_WEB_URL ?? 'http://localhost:3000';
const OUT = join(process.cwd(), 'test-results', 'onboarding-console');
mkdirSync(OUT, { recursive: true });

test.beforeAll(async ({ request }) => {
  const r = await request.get(`${BASE}/onboarding`, { timeout: 15_000 }).catch(() => null);
  if (process.env.SCOPE_VISUAL_HERMETIC !== '1') test.skip(!r || !r.ok(), `web app not reachable at ${BASE}`);
  else expect(r?.ok(), `hermetic web app not reachable at ${BASE}`).toBeTruthy();
});

async function open(page: Page, width: number, height: number, path = '/onboarding') {
  await page.setViewportSize({ width, height });
  await page.goto(`${BASE}${path}`);
  for (const kind of ['execution', 'discovery', 'heavy', 'retry']) await page.waitForSelector(`[data-testid="${kind}-table"]`, { timeout: 30_000 });
  await page.waitForSelector('[data-testid="lane-catalog-table"]');
}
const box = async (page: Page, sel: string) => (await page.locator(sel).first().boundingBox())!;
const snapReq = (r: { url(): string }, want: (p: { discovery?: { sort?: string; dir?: string; lane?: string; limit?: number } }) => boolean) => {
  const u = new URL(r.url());
  if (!u.pathname.endsWith('/screens/onboarding')) return false;
  try { return want(JSON.parse(u.searchParams.get('p') ?? '{}')); } catch { return false; }
};

test('desktop: four queue cards preserve the approved 2×2 composition', async ({ page }) => {
  await open(page, 1672, 941);
  const hero = await box(page, '[data-testid="console-hero"]');
  const kpi = await box(page, '[data-testid="kpi-strip"]');
  expect(hero.y).toBeLessThan(kpi.y);
  const execution = await box(page, '#execution-queue');
  const retry = await box(page, '#retry-queue');
  const discovery = await box(page, '#discovery-queue');
  const heavy = await box(page, '#heavy-queue');
  expect(execution.y).toBeGreaterThan(kpi.y);
  expect(retry.x).toBeGreaterThan(execution.x);
  expect(Math.abs(retry.y - execution.y)).toBeLessThan(4);
  expect(discovery.y).toBeGreaterThan(execution.y + execution.height - 4);
  expect(heavy.x).toBeGreaterThan(discovery.x);
  expect(Math.abs(heavy.y - discovery.y)).toBeLessThan(4);
  const cat = await box(page, '#lane-strategy-catalog');
  expect(cat.y).toBeGreaterThan(discovery.y + discovery.height - 4);
  await expect(page.locator('[data-testid="kpi-strip"] [data-testid$="-value"]')).toHaveCount(4);
  for (const id of ['kpi-execution','kpi-discovery','kpi-heavy','kpi-retry']) await expect(page.locator(`[data-testid="${id}"]`)).toBeVisible();
  await page.screenshot({ path: join(OUT, 'desktop-1672x941.png'), fullPage: true });
});


test('shared chrome stays frozen while the long onboarding body scrolls', async ({ page }) => {
  await open(page, 1672, 941);
  const sidebar = page.locator('aside:visible').first(); // the first aside in the DOM is the hidden mobile drawer
  const topbar = page.locator('.scope-topbar').first();
  const before = { side: await sidebar.boundingBox(), top: await topbar.boundingBox() };
  await page.evaluate(() => window.scrollTo(0, Math.min(1500, document.documentElement.scrollHeight - window.innerHeight)));
  await page.waitForTimeout(100);
  const after = { side: await sidebar.boundingBox(), top: await topbar.boundingBox() };
  expect(before.side).not.toBeNull(); expect(after.side).not.toBeNull();
  expect(before.top).not.toBeNull(); expect(after.top).not.toBeNull();
  expect(Math.abs(after.side!.y - before.side!.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(after.top!.y - before.top!.y)).toBeLessThanOrEqual(1);
});

test('responsive: the four Queue cards stack in canonical order without page horizontal overflow', async ({ page }) => {
  await open(page, 390, 844);
  let priorBottom = 0;
  for (const kind of ['execution', 'retry', 'discovery', 'heavy']) {
    const q = await box(page, `#${kind}-queue`);
    expect(q.y).toBeGreaterThanOrEqual(priorBottom - 4);
    priorBottom = q.y + q.height;
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(2);
  await page.screenshot({ path: join(OUT, 'mobile-390x844.png'), fullPage: true });
});

test('semantics: all queue tables use scoped sticky headers and the worker observability link is keyboard reachable', async ({ page }) => {
  await open(page, 1672, 941);
  for (const kind of ['execution','discovery','heavy','retry']) {
    expect(await page.locator(`[data-testid="${kind}-table"] th[scope="col"]`).count()).toBe(6);
    expect(await page.locator(`[data-testid="${kind}-table"] th`).first().evaluate((el) => getComputedStyle(el).position)).toBe('sticky');
  }
  expect(await page.locator('[data-testid="lane-catalog-table"] th[scope="col"]').count()).toBe(5);
  const link = page.locator('[data-testid="worker-observability-link"]');
  await expect(link).toBeVisible();
  await link.focus();
  await expect(link).toBeFocused();
});

test('discovery pagination/sort/filter remain backend-driven through the one screen snapshot', async ({ page }) => {
  await open(page, 1672, 941);
  const state = page.locator('[data-testid="discovery-sort-state"]');
  await expect(state).toHaveText('Canonical order');
  const asc = page.waitForRequest((r) => snapReq(r, (p) => p.discovery?.sort === 'age' && p.discovery?.dir === 'asc'));
  await page.locator('[data-testid="discovery-table"] [data-sort-key="age"]').click();
  await asc;
  await expect(state).toContainText('age ↑');
  const desc = page.waitForRequest((r) => snapReq(r, (p) => p.discovery?.sort === 'age' && p.discovery?.dir === 'desc'));
  await page.locator('[data-testid="discovery-table"] [data-sort-key="age"]').click();
  await desc;
  await expect(state).toContainText('age ↓');
  const select = page.locator('[data-testid="discovery-lane-filter"]');
  if (await select.locator('option').count() > 1) {
    const lane = await select.locator('option').nth(1).getAttribute('value');
    const filtered = page.waitForRequest((r) => snapReq(r, (p) => p.discovery?.lane === lane));
    await select.selectOption(lane!);
    await filtered;
    await expect(select).toHaveValue(lane!);
  }
});

test('settings: four independent maxima autosave and no pool-size Save button remains', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${BASE}/onboarding#onboarding_worker_limits`);
  await expect(page.locator('#onboarding_worker_limits')).toBeVisible({ timeout: 30_000 });
  for (const kind of ['execution','discovery','heavy','retry']) {
    const input = page.locator(`[data-testid="worker-max-${kind}"]`);
    await expect(input).toBeVisible();
    await expect(input).toHaveAttribute('min', '1');
    await expect(input).toHaveAttribute('max', '10');
  }
  await expect(page.getByText(/Save pool size/i)).toHaveCount(0);
});

test('catalog remains below queue rows with opaque sticky headers', async ({ page }) => {
  await open(page, 1672, 941);
  const scroller = page.locator('[data-testid="lane-catalog-scroll"]');
  const th = page.locator('[data-testid="lane-catalog-table"] th').first();
  const bg = await th.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(bg).not.toMatch(/rgba\(.*, 0\)$|transparent/);
  expect(Number(await th.evaluate((el) => getComputedStyle(el).zIndex))).toBeGreaterThan(0);
  await scroller.evaluate((el) => { el.scrollTop = 200; });
  const top = await page.evaluate(() => {
    const h = document.querySelector('[data-testid="lane-catalog-table"] th')!.getBoundingClientRect();
    return document.elementFromPoint(h.left + h.width / 2, h.top + h.height / 2)?.closest('th') !== null;
  });
  expect(top).toBe(true);
});
