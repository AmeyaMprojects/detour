const { chromium } = require("playwright");
const OUT = require("path").join(__dirname, "../docs/screenshots/");
const URL = "http://localhost:5173/";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function open(browser, opts) {
  const ctx = await browser.newContext({ ...opts, locale: "en-GB" });
  // start from MG Road so the shots skip the "Where are you starting from?" card
  await ctx.addInitScript(() => localStorage.setItem("detour.start", JSON.stringify({ name: "MG Road", ll: [77.60679, 12.975526], mine: false })));
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("pageerror", e.message));
  await page.goto(URL, { waitUntil: "networkidle" });
  await page.waitForSelector("#hint:not([hidden])", { timeout: 60000 });
  await sleep(7000); // tilt animation + 3D tiles
  return { ctx, page };
}
const shot = (page, name) => page.screenshot({ path: OUT + name, type: "jpeg", quality: 84 }).then(() => console.log("saved", name));

(async () => {
  const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
  const desk = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 };

  let { ctx, page } = await open(browser, desk);
  await shot(page, "hero.jpg");

  await page.fill("#query", "coffee");
  await sleep(1500);
  await shot(page, "results.jpg");
  await page.click("#sortBar button:nth-child(2)");
  await sleep(1200);
  await shot(page, "nicest-walk.jpg");

  await page.click("#clear");
  await sleep(500);
  await page.click("#chip");
  await sleep(500);
  await page.click('[data-intent="lunch"]').catch(() => console.log("no lunch preset"));
  await sleep(4000);
  await shot(page, "settings.jpg");
  await page.click("#chip").catch(() => {});
  await sleep(300);

  await page.click("#dim");
  await sleep(4000);
  await shot(page, "flat-2d.jpg");
  await ctx.close();

  ({ ctx, page } = await open(browser, { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }));
  await shot(page, "mobile.jpg");
  await ctx.close();
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
