// Measures the By day / By week slide in a real (headless Edge) page where transitions run.
const { launch } = require('./browser.js');
const { start } = require('./server.js');

(async () => {
  const server = await start(5192);
  const b = await launch(9334);
  const ctx = await b.browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await page.goto('http://127.0.0.1:5192/alert-demo.html');
  const P = page.frameLocator('#panel');
  await P.locator('[data-toggle="usage"]').waitFor();
  await P.locator('[data-toggle="usage"]').click();
  await P.locator('#details-toggle').click();
  await page.waitForTimeout(500);
  const frame = page.frames().find((f) => f.url().includes('alert-panel.html'));
  const sample = (id, ms, n) =>
    frame.evaluate(
      async ([id, ms, n]) => {
        const body = document.querySelector(`.more-table[data-table="${id}"] .mt-body`);
        const out = [];
        for (let i = 0; i < n; i += 1) {
          await new Promise((r) => setTimeout(r, ms));
          out.push(Math.round(body.getBoundingClientRect().height));
        }
        return out;
      },
      [id, ms, n]
    );
  for (const id of ['day', 'week']) {
    const head = P.locator(`.mt-head[data-table="${id}"]`);
    await head.click();
    const opening = await sample(id, 30, 9);
    await page.waitForTimeout(300);
    const full = (await sample(id, 10, 1))[0];
    await head.click();
    const closing = await sample(id, 30, 9);
    await page.waitForTimeout(300);
    const end = (await sample(id, 10, 1))[0];
    console.log(id, { opening: opening.join(' '), full, closing: closing.join(' '), end });
  }
  // A redraw (the panel refreshes every 30 seconds) must not shut an open table.
  await P.locator('.mt-head[data-table="day"]').click();
  await page.waitForTimeout(400);
  await frame.evaluate(() => window.postMessage({ type: 'state', state: JSON.parse(JSON.stringify(window.DEMO_STATES['Work|Work'])) }, '*'));
  await page.waitForTimeout(300);
  console.log('open after a redraw:', await P.locator('.more-table[data-table="day"]').getAttribute('class'));
  await b.close();
  server.close();
})();
