// The main journeys of SCOPE, done as a person does them: by the menu, the search box, a row, a form.
// They run against staging or the test-owned stack, and leave the data as they found it.
import { expect, test, type Page } from 'playwright/test';

const MENU = ['Today', 'Pipeline', 'Explore', 'Queue', 'Analytics', 'Observability', 'Logs', 'CV', 'Config', 'Browser'];
// The screens that live as tabs inside a menu entry.
const TABS: Record<string, string[]> = {
  Today: ['Systems'],
  Pipeline: ['Follow-ups'],
  Explore: ['Portals'],
  Observability: ['Health', 'Onboarding', 'Capacity'],
};

const menu = (page: Page) => page.getByRole('navigation', { name: 'Main' });
const PERCENT = /^\d{1,3}%$/;
async function openFromMenu(page: Page, item: string) {
  await menu(page).getByRole('link', { name: new RegExp(`^${item}`) }).click();
  await expect(menu(page).getByRole('link', { name: new RegExp(`^${item}`) })).toHaveAttribute('aria-current', 'page');
}

async function openTab(page: Page, item: string, tab: string) {
  const link = page.getByRole('navigation', { name: `${item} sections` }).getByRole('link', { name: tab, exact: true });
  await link.click();
  await expect(link).toHaveAttribute('aria-current', 'page');
}

test.beforeEach(async ({ page }) => {
  await page.goto('/today');
});

test('the panel shows no maturity label and no report button', async ({ page }) => {
  await expect(page.getByTestId('release-version')).toHaveText(/^SCOPE( v\d{4}\.\d{2}\.\d{6})?$/);
  await expect(page.getByRole('button', { name: /report/i })).toHaveCount(0);
});

test('every menu item and tab opens its screen without an error', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('response', (response) => { if (response.status() >= 500) errors.push(`${response.status()} ${response.url()}`); });
  for (const item of MENU) {
    await openFromMenu(page, item);
    await expect(page.getByRole('heading', { level: 1 }).first(), item).toBeVisible();
    for (const tab of TABS[item] ?? []) {
      await openTab(page, item, tab);
      await expect(page.getByRole('heading', { level: 1 }).first(), `${item} > ${tab}`).toBeVisible();
    }
  }
  expect(errors).toEqual([]);
});

test('the inbox is searched and a posting is opened', async ({ page }) => {
  await openFromMenu(page, 'Pipeline');
  const rows = page.getByTestId('inbox-row');
  await expect(rows.first()).toBeVisible();
  const before = await rows.count();

  await page.getByPlaceholder('Filter by company or role…').fill('Quartz Analytics');
  await expect(rows.filter({ hasNotText: 'Quartz Analytics' })).toHaveCount(0);
  await expect(rows.first()).toBeVisible();
  expect(await rows.count()).toBeLessThan(before);

  await rows.first().getByTestId('posting-ref').click();
  await expect(page.getByTestId('posting-detail')).toContainText('Quartz Analytics');
  await expect(page.getByTestId('posting-detail')).toContainText('This is a mock posting.');
  const match = page.getByTestId('posting-match');
  await expect(match).toContainText('Match with Main resume');
  await expect(match.getByText(PERCENT).first()).toBeVisible();
  await expect(match).toContainText('Covered by the resume');
});

test('Today lists the fresh matches with their percentage', async ({ page }) => {
  await openFromMenu(page, 'Today');
  await expect(page.getByRole('heading', { level: 1 })).toContainText(/\d+ new match/);
  const fresh = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Fresh matches this week' }) });
  await expect(fresh.getByText(PERCENT).first()).toBeVisible();
  expect(await fresh.getByText(PERCENT).count()).toBe(await fresh.getByRole('link', { name: 'Open the posting' }).count());
});

test('a follow-up is logged, is still there after a reload, and is removed', async ({ page }) => {
  await openFromMenu(page, 'Pipeline');
  await openTab(page, 'Pipeline', 'Follow-ups');
  const row = page.getByRole('row').filter({ hasText: 'Bluefin Systems' }).first();
  const history = page.getByRole('button', { name: /follow-up history for Bluefin Systems/ });
  const note = `journey note ${Date.now()}`;
  await row.getByRole('button', { name: 'Log', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Notes').fill(note);
  await dialog.getByRole('button', { name: 'Log follow-up' }).click();
  await expect(dialog).toBeHidden();

  await page.reload();
  await history.click();
  const entry = page.getByRole('listitem').filter({ hasText: note });
  await expect(entry).toBeVisible();
  await entry.hover();
  await entry.getByRole('button', { name: /^Remove follow-up/ }).click();
  await expect(entry).toHaveCount(0);
});

test('the active resume is edited and the edit is still there after a reload', async ({ page }) => {
  await openFromMenu(page, 'CV');
  await expect(page.getByRole('button', { name: /^Main resume/ })).toContainText('Active');
  const content = page.getByRole('textbox', { name: 'Content (Markdown)' });
  await expect(content).toHaveValue(/Robin Example/);
  const original = await content.inputValue();
  const added = `Journey line ${Date.now()}`;
  await content.fill(`${original}\n${added}\n`);
  await expect(page.getByText('Resume saved')).toBeVisible();
  await page.reload();
  await expect(content).toHaveValue(new RegExp(added));
  await content.fill(original);
  await expect(page.getByText('Resume saved')).toBeVisible();
});

test('the tracker is filtered by status and by text', async ({ page }) => {
  await openFromMenu(page, 'Pipeline');
  await page.getByRole('button', { name: /^APPLIED/ }).click();
  await expect(page.getByTestId('inbox-row')).toHaveCount(0); // the tracker replaced the inbox
  await expect(page.getByRole('row').filter({ hasText: 'Bluefin Systems' }).first()).toBeVisible(); // more than one posting is fine
  await expect(page.getByRole('row').filter({ hasText: 'Northwind Labs' })).toHaveCount(0);
  await page.getByPlaceholder('Search company or role…').fill('nothing has this name');
  await expect(page.getByText('No matches')).toBeVisible();
});

test('a setting is changed and is still there after a reload', async ({ page }) => {
  await openFromMenu(page, 'Config');
  const retention = page.getByTestId('log-retention-days');
  await expect(retention).not.toHaveValue('');
  const original = await retention.inputValue();
  const changed = original === '9' ? '8' : '9';
  await retention.fill(changed);
  await expect(page.getByText('Log settings saved')).toBeVisible();
  await page.reload();
  await expect(retention).toHaveValue(changed);
  await retention.fill(original);
  await expect(page.getByText('Log settings saved')).toBeVisible();
});

test('the Browser screen shows the page its own Chrome opens', async ({ page }) => {
  await openFromMenu(page, 'Browser');
  await expect(page.getByRole('img', { name: "The page open in SCOPE's browser" })).toBeVisible();
  await page.getByRole('textbox', { name: 'Address' }).fill('example.com');
  await page.getByRole('button', { name: 'Go', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Example Domain' })).toBeVisible();
});

test('Health and Observability show the live system', async ({ page }) => {
  await openFromMenu(page, 'Observability');
  await openTab(page, 'Observability', 'Health');
  await expect(page.getByRole('row').filter({ hasText: 'Gmail' }).first()).toBeVisible();
  await openFromMenu(page, 'Observability');
  await expect(page.getByRole('heading', { name: 'Job flow, last 24 hours' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Workers', exact: true })).toBeVisible();
});
