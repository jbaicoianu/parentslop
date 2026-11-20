#!/usr/bin/env node
/**
 * Renders the link-preview cards for shared menus (static/og/menu-<occasion>.jpg, 1200x630), one per
 * occasion emoji. They're static files; re-run this only to change the design.
 *
 *   PLAYWRIGHT=/path/to/node_modules/playwright-core CHROME=/usr/bin/google-chrome node tools/og-images/render.js
 *
 * Needs playwright-core and a Chrome with a color emoji font. Keep OCCASIONS in sync with
 * lib/shared-menus.js (occasionFor) and the emoji in static/tracker/components/ps-shared-menu.js.
 */
const path = require("path");
const fs = require("fs");
const { chromium } = require(process.env.PLAYWRIGHT || "playwright-core");

const OCCASIONS = {
  default: "\u{1F37D}️", thanksgiving: "\u{1F983}", christmas: "\u{1F384}", birthday: "\u{1F382}", bbq: "\u{1F356}",
  picnic: "\u{1F9FA}", brunch: "\u{1F95E}", newyear: "\u{1F386}", easter: "\u{1F423}", halloween: "\u{1F383}",
  hanukkah: "\u{1F54E}", pizza: "\u{1F355}", taco: "\u{1F32E}",
};

const page = (emoji) => `<!doctype html><html><head><meta charset="utf-8"><style>
  html, body { margin: 0; width: 1200px; height: 630px; overflow: hidden; }
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; color: #fff8ee; display: flex; align-items: center;
         background: radial-gradient(circle at 82% 18%, rgba(255,214,140,0.38), transparent 45%),
                     linear-gradient(140deg, #7c2d12 0%, #b45309 55%, #d97706 100%); }
  .wrap { display: flex; align-items: center; gap: 64px; padding: 0 96px; }
  .emoji { font-size: 260px; line-height: 1; filter: drop-shadow(0 18px 30px rgba(0,0,0,0.25)); }
  h1 { margin: 0 0 18px; font-size: 76px; line-height: 1.05; letter-spacing: -0.02em; font-weight: 800; }
  p { margin: 0; font-size: 36px; line-height: 1.3; opacity: 0.95; max-width: 640px; }
  .brand { position: absolute; left: 96px; bottom: 44px; font-size: 26px; font-weight: 700; opacity: 0.75; letter-spacing: 0.02em; }
</style></head><body>
  <div class="wrap"><div class="emoji">${emoji}</div>
    <div><h1>Help plan the menu</h1><p>See what's needed and sign up to bring something.</p></div></div>
  <div class="brand">ParentSlop · shared menu</div>
</body></html>`;

(async () => {
  const out = path.join(__dirname, "..", "..", "static", "og");
  fs.mkdirSync(out, { recursive: true });
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, headless: true });
  const tab = await browser.newPage({ viewport: { width: 1200, height: 630 } });
  for (const [key, emoji] of Object.entries(OCCASIONS)) {
    await tab.setContent(page(emoji));
    await tab.waitForTimeout(150);
    const file = path.join(out, `menu-${key}.jpg`);
    await tab.screenshot({ path: file, type: "jpeg", quality: 86 });
    console.log(`${file} ${fs.statSync(file).size} bytes`);
  }
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
