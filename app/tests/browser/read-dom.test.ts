// readDom in a real browser: every card of a listing is read, not only the first <article>.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firefox } from 'playwright';
import { readDom } from '../../src/extraction/browser.ts';

test('readDom reads listings, single articles and <main>', async () => {
  const browser = await firefox.launch();
  try {
    const page = await browser.newPage();
    const text = async (html: string) => {
      await page.setContent(html);
      return (await readDom(page)).text;
    };
    const cards = await text('<nav>Menu</nav><article>Backend Engineer</article><article>Data Engineer</article>');
    assert.match(cards, /Backend Engineer/);
    assert.match(cards, /Data Engineer/, 'all the cards of a listing are read');
    assert.doesNotMatch(cards, /Menu/);
    assert.equal(await text('<div>Cookie talk</div><article>The only job</article>'), 'The only job', 'a single article narrows');
    const main = await text('<div>Outside</div><main><article>One</article><article>Two</article></main>');
    assert.match(main, /One[\s\S]*Two/);
    assert.doesNotMatch(main, /Outside/, '<main> is preferred');
  } finally {
    await browser.close();
  }
});
