import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chromium } from 'playwright';
import { createApp } from './src/server.js';

const app = await createApp({ seed: true, intervalMs: 0 });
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
  await page.locator('#feed [data-seq="44"]').waitFor();
  if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/krikbuzz-desktop.png` });

  await page.getByRole('tab', { name: 'Commentary' }).focus();
  await page.keyboard.press('ArrowRight');
  await page.getByRole('table', { name: 'Batting' }).waitFor();
  await page.keyboard.press('ArrowLeft');
  await page.getByRole('heading', { name: 'Ball by ball' }).waitFor();
  await page.getByRole('button', { name: 'Who is the top scorer?' }).click();
  await page.waitForFunction(() => /highest score/.test(document.getElementById('answer').textContent));

  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Maya');
  await page.getByLabel('Email', { exact: true }).fill('maya@example.com');
  await page.getByLabel('Password', { exact: true }).fill('long-batting-password');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).waitFor();

  const nextOver = (await (await fetch(origin + '/api/matches/demo')).json()).prediction.over;
  await page.locator('.buckets label').filter({ hasText: '6–10' }).click();
  assert.equal(await page.locator('input[value="6-10"]').isChecked(), true);
  await page.getByRole('button', { name: 'Lock prediction' }).click();
  await page.getByText('Your pick is 6-10 runs.').waitFor();
  // The seed is partway through over 8. Finish it, then send 6 singles in over 9.
  assert.equal(nextOver, 9);
  for (let i = 0; i < 10; i++) app.deliver({ batRuns: 1 });
  await page.getByText('10 pts', { exact: true }).waitFor();
  await page.locator('#feed [data-seq="54"]').waitFor();

  await page.getByRole('textbox', { name: 'Chat message' }).fill('That was a great over!');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByRole('log').getByText('That was a great over!').waitFor();
  await page.getByRole('textbox', { name: 'Chat message' }).fill('I will kill you');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByText('That message was blocked.').waitFor();

  await page.waitForFunction(() => JSON.parse(localStorage.getItem('krikbuzz-scorecard-v1'))?.seq >= 54);
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await context.setOffline(true);
  await page.reload();
  await page.locator('#feed [data-seq="54"]').waitFor();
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
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  if (process.env.SCREENSHOT_DIR) await mobile.screenshot({ path: `${process.env.SCREENSHOT_DIR}/krikbuzz-mobile.png` });
  assert.deepEqual(errors, []);
  console.log('Chromium passed sign-up, live score, keyboard tabs, prediction settlement, chat and moderation, offline scorecard, reconnect replay, and mobile layout.');
} finally {
  await browser?.close();
  await app.close();
}
