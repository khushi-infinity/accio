import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chromium } from 'playwright';
import { createApp } from './src/server.js';

const app = await createApp({ seed: true, intervalMs: 0 });
const [serveApp] = app.server.listeners('request');
let scoreFixture;
app.server.removeListener('request', serveApp);
app.server.on('request', (request, response) => {
  if (request.url !== '/api/matches/demo' || request.method !== 'GET' || !scoreFixture) {
    serveApp(request, response);
    return;
  }
  response.writeHead(scoreFixture.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(scoreFixture.data));
});
let browser;
try {
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  await page.getByText('Connected', { exact: true }).waitFor();
  await page.getByRole('heading', { name: 'India vs Australia' }).waitFor();
  await page.getByText('Demo match', { exact: true }).waitFor();
  await page.getByText('Simulation live', { exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('.matchday-art').naturalWidth === 640);
  await page.locator('#feed [data-seq="44"]').waitFor();
  const ratios = await page.evaluate(() => {
    const luminance = color => color.match(/\d+/g).slice(0, 3).reduce((sum, sample, index) => {
      const value = Number(sample) / 255;
      return sum + [0.2126, 0.7152, 0.0722][index] * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    }, 0);
    return [
      ['.demo-label', '.demo-label'], ['.team-note', '.hero'], ['.is-latest .ball-index', '.is-latest'], ['.feature-foot', '.prediction-panel']
    ].map(([label, surface]) => {
      const text = luminance(getComputedStyle(document.querySelector(label)).color);
      const background = luminance(getComputedStyle(document.querySelector(surface)).backgroundColor);
      return (Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05);
    });
  });
  assert.ok(ratios.every(ratio => ratio >= 4.5), `Small labels need contrast ratios of at least 4.5:1, measured ${ratios.join(', ')}`);
  if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/krikbuzz-desktop.png` });

  await page.getByRole('tab', { name: 'Commentary' }).focus();
  await page.keyboard.press('ArrowRight');
  await page.getByRole('table', { name: 'Batting' }).waitFor();
  await page.keyboard.press('ArrowLeft');
  await page.getByRole('heading', { name: 'Ball by ball' }).waitFor();
  await page.locator('.drawer-nav [data-drawer-open="ask"]').click();
  await page.getByRole('button', { name: 'Who is the top scorer?' }).click();
  await page.waitForFunction(() => /highest score/.test(document.getElementById('answer').textContent));
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Maya');
  await page.getByLabel('Email', { exact: true }).fill('maya@example.com');
  await page.getByLabel('Password', { exact: true }).fill('long-batting-password');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).waitFor();

  const initialSnapshot = await (await fetch(origin + '/api/matches/demo')).json();
  const nextOver = initialSnapshot.prediction.over;
  await page.locator('.drawer-nav [data-drawer-open="predict"]').click();
  await page.locator('.buckets label').filter({ hasText: '6–10' }).click();
  assert.equal(await page.locator('input[value="6-10"]').isChecked(), true);
  await page.getByRole('button', { name: 'Lock prediction' }).click();
  await page.getByText('Your pick is 6-10 runs.').waitFor();
  await page.keyboard.press('Escape');
  // The seed is partway through over 8. Finish it, then send 6 singles in over 9.
  assert.equal(nextOver, 9);
  for (let i = 0; i < 10; i++) app.deliver({ batRuns: 1 });
  await page.locator('#feed [data-seq="54"]').waitFor();
  await page.locator('.drawer-nav [data-drawer-open="leaderboard"]').click();
  await page.getByText('10 pts', { exact: true }).waitFor();
  await page.keyboard.press('Escape');

  await page.locator('.drawer-nav [data-drawer-open="chat"]').click();
  await page.getByRole('textbox', { name: 'Chat message' }).fill('That was a great over!');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByRole('log').getByText('That was a great over!').waitFor();
  await page.getByRole('textbox', { name: 'Chat message' }).fill('I will kill you');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByText('That message was blocked.').waitFor();
  await page.keyboard.press('Escape');

  await page.waitForFunction(() => JSON.parse(localStorage.getItem('krikbuzz-scorecard-v1'))?.seq >= 54);
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  // Inspect the service worker cache directly so this does not only exercise localStorage.
  const cacheDeadline = Date.now() + 5000;
  let cachedSeq = 0;
  do {
    cachedSeq = await page.evaluate(async () => {
      const response = await caches.match('/api/matches/demo');
      return response ? (await response.json()).seq : 0;
    });
    if (cachedSeq < 54) await new Promise(resolve => setTimeout(resolve, 50));
  } while (cachedSeq < 54 && Date.now() < cacheDeadline);
  assert.ok(cachedSeq >= 54, 'Latest score is cached by the service worker');

  scoreFixture = { status: 200, data: initialSnapshot };
  assert.equal(await page.evaluate(async () => (await (await fetch('/api/matches/demo')).json()).seq), 44);
  scoreFixture = { status: 503, data: { error: 'Fixture maintenance' } };
  const recovered = await page.evaluate(async () => {
    const response = await fetch('/api/matches/demo');
    return { cached: response.headers.get('X-Krikbuzz-Cache'), data: await response.json() };
  });
  assert.equal(recovered.cached, 'scorecard');
  assert.equal(recovered.data.seq, 54, 'A late network response did not roll back the cached score');
  assert.deepEqual(recovered.data.chat, []);
  scoreFixture = null;
  await page.evaluate(() => localStorage.removeItem('krikbuzz-scorecard-v1'));
  await context.setOffline(true);
  await page.reload();
  await page.locator('#feed [data-seq="54"]').waitFor();
  await page.waitForFunction(() => document.querySelector('.matchday-art').naturalWidth === 640);
  await page.getByRole('tab', { name: 'Scorecard' }).click();
  await page.getByRole('table', { name: 'Batting' }).waitFor();
  await page.getByText('Live connection lost.', { exact: false }).waitFor();
  app.deliver({ batRuns: 6 });
  app.deliver({ batRuns: 4 });
  await context.setOffline(false);
  await page.getByText('Connected', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Sign out', exact: true }).waitFor();
  await page.getByRole('tab', { name: 'Commentary' }).click();
  await page.locator('#feed [data-seq="56"]').waitFor();
  assert.equal(await page.locator('#feed [data-seq="55"]').count(), 1);

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  mobile.on('pageerror', error => errors.push(error.message));
  await mobile.goto(origin);
  await mobile.locator('#feed [data-seq="56"]').waitFor();
  for (const width of [320, 390, 680, 768]) {
    await mobile.setViewportSize({ width, height: 844 });
    assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const sizes = await mobile.evaluate(() => ({
      commentary: parseFloat(getComputedStyle(document.querySelector('.ball-copy')).fontSize),
      predictionHint: parseFloat(getComputedStyle(document.querySelector('.feature-foot')).fontSize),
      signIn: document.getElementById('auth-open').getBoundingClientRect().height
    }));
    assert.ok(sizes.commentary >= 16 && sizes.predictionHint >= 14 && sizes.signIn >= 44);
  }
  await mobile.setViewportSize({ width: 390, height: 844 });
  const predict = mobile.locator('.match-links [data-drawer-open="predict"]');
  await predict.click();
  await mobile.locator('#drawer-predict').waitFor({ state: 'visible' });
  await mobile.keyboard.press('Escape');
  await mobile.locator('#drawer-predict').waitFor({ state: 'hidden' });
  if (process.env.SCREENSHOT_DIR) {
    await mobile.evaluate(() => scrollTo(0, 0));
    await mobile.screenshot({ path: `${process.env.SCREENSHOT_DIR}/krikbuzz-mobile.png` });
  }
  app.deliver({ batRuns: 0, wicket: true });
  await mobile.locator('#feed .is-latest[data-moment="wicket"]').getByText('Wicket', { exact: true }).waitFor();
  await mobile.getByText('Demo match', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log('Chromium passed sign-up, live score, keyboard tabs, prediction settlement, chat and moderation, offline cache recovery, reconnect replay, live wicket emphasis, label contrast, and mobile layout.');
} finally {
  await browser?.close();
  await app.close();
}
