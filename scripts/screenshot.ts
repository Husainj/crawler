/**
 * screenshot.ts — capture the dashboard (for the README, the video, or design review).
 *   npx tsx scripts/screenshot.ts [url] [out.png] [width]
 */
import { chromium } from 'playwright';

const [url = 'http://localhost:3000', out = 'data/dashboard.png', width = '1440'] = process.argv.slice(2);
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: Number(width), height: 900 }, deviceScaleFactor: 2 });
await page.goto(url, { waitUntil: 'networkidle' });
await page.waitForTimeout(2500); // let a few live updates land
await page.screenshot({ path: out, fullPage: true });
await browser.close();
console.log(`saved ${out}`);
