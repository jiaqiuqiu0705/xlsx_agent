import { chromium } from "playwright";

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });

  page.on("console", (msg) => {
    if (msg.type() === "error") console.log("CONSOLE ERROR:", msg.text());
  });

  await page.goto("http://localhost:3456");
  await page.waitForTimeout(2000);

  const input = page.locator("textarea").first();
  await input.fill("LB1240 2025年年报资产负债率");

  const submitBtn = page.locator("#submitBtn").first();
  await submitBtn.click();
  console.log("Submitted...");

  await page.waitForSelector(".xlsx-sheet-tab.active", { timeout: 180000 });
  await page.waitForTimeout(5000);

  // Check initial scroll
  const initial = await page.evaluate(() => {
    const wrap = document.querySelector(".xlsx-table-wrap");
    const pinInfo = document.querySelector(".preview-pin-info")?.textContent;
    return { scrollTop: wrap?.scrollTop, scrollLeft: wrap?.scrollLeft, pinInfo };
  });
  console.log("Initial:", JSON.stringify(initial));

  await page.screenshot({ path: "screenshots/scroll-1.png" });

  // Click next pin (›)
  const nextBtn = page.locator(".preview-pin-nav button").last();
  if (await nextBtn.isVisible()) {
    await nextBtn.click();
    await page.waitForTimeout(1000);

    const afterNext = await page.evaluate(() => {
      const wrap = document.querySelector(".xlsx-table-wrap");
      const pinInfo = document.querySelector(".preview-pin-info")?.textContent;
      return { scrollTop: wrap?.scrollTop, scrollLeft: wrap?.scrollLeft, pinInfo };
    });
    console.log("After next:", JSON.stringify(afterNext));
    await page.screenshot({ path: "screenshots/scroll-2-next.png" });

    // Click prev pin (‹) — should scroll back
    const prevBtn = page.locator(".preview-pin-nav button").first();
    await prevBtn.click();
    await page.waitForTimeout(1000);

    const afterPrev = await page.evaluate(() => {
      const wrap = document.querySelector(".xlsx-table-wrap");
      const pinInfo = document.querySelector(".preview-pin-info")?.textContent;
      return { scrollTop: wrap?.scrollTop, scrollLeft: wrap?.scrollLeft, pinInfo };
    });
    console.log("After prev:", JSON.stringify(afterPrev));
    await page.screenshot({ path: "screenshots/scroll-3-prev.png" });
  }

  await browser.close();
})();
