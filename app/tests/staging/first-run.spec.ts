// A new person's first visit: the only journey that needs an installation with no data.
import { expect, test, type Page } from 'playwright/test';
import { FRESH_WEB } from './playwright.config.ts';

test.use({ baseURL: FRESH_WEB });

/** Plays the connected ChatGPT, which takes the queued work and returns the answer through this same API. */
async function answerAsChatGpt(page: Page, answer: string) {
  const post = (path: string, body: object) => page.evaluate(async ([url, json]) => {
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: json });
    return (await response.json()).data;
  }, [`/api/observability/ai-queue/${path}`, JSON.stringify(body)]);
  let item: { id: number; kind: string } | null = null;
  await expect.poll(async () => (item = await post('claim', { agent: 'chatgpt-tunnel' }))?.kind).toBe('cv-ingest');
  await post(`${item!.id}/answer`, { answer });
}

test('a new person pastes a resume and gets a set-up panel', async ({ page }) => {
  const aiTool = page.waitForResponse((response) => response.url().endsWith('/ai-queue')); // the panel asks which AI reads the resume
  await page.goto('/today');
  await expect(page.getByRole('heading', { name: /^Drop your CV/ })).toBeVisible();
  await (await aiTool).finished();

  await page.getByRole('textbox', { name: 'Your CV' }).fill('# Casey Sample\n\nBackend engineer. Python and PostgreSQL.\n');
  await page.getByRole('button', { name: 'Read my CV' }).click();
  await answerAsChatGpt(page, '<<cv:start>>\n# CV -- Casey Sample\n\n## Skills\n- **Backend:** Python, PostgreSQL\n<<cv:end>>\n');
  await expect(page.getByRole('textbox', { name: 'CV text' })).toHaveValue(/Casey Sample/);
  await page.getByRole('button', { name: 'Save & find my matches' }).click();
  await expect(page).toHaveURL(/\/explore/);

  await page.goto('/cv');
  await expect(page.getByRole('button', { name: /^Main resume/ })).toContainText('Active');
  await expect(page.getByRole('textbox', { name: 'Content (Markdown)' })).toHaveValue(/Casey Sample/);

  await page.goto('/today');
  await expect(page.getByRole('heading', { name: 'Let\'s finish setting you up' })).toBeVisible();
});
