import { chromium } from "playwright";

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });

  // Capture all console messages
  page.on("console", (msg) => {
    if (msg.type() === "error" || msg.text().includes("[DEBUG")) {
      console.log("CONSOLE:", msg.text().substring(0, 500));
    }
  });

  await page.goto("http://localhost:3456");
  await page.waitForTimeout(2000);

  // Type question
  const input = page.locator("textarea").first();
  await input.fill("中原油田2025年年报资产负债率是多少");

  // Submit
  const submitBtn = page.locator("#submitBtn").first();
  await submitBtn.click();
  console.log("Submitted question...");

  // Wait for the assistant message to appear (chat bubble)
  try {
    await page.waitForSelector(".assistant-msg", { timeout: 5000 });
    console.log("Assistant started responding");
  } catch {
    console.log("No assistant message yet");
  }

  // Wait for the preview panel to open (look for xlsx-sheet-tab)
  try {
    await page.waitForSelector(".xlsx-sheet-tab.active", { timeout: 180000 });
    console.log("Preview panel loaded with active sheet tab");
  } catch {
    console.log("Timed out waiting for sheet tab");
  }

  // Wait a bit more for rendering and pin placement
  await page.waitForTimeout(5000);

  // Check scroll position
  const scrollState = await page.evaluate(() => {
    const wrap = document.querySelector(".xlsx-table-wrap");
    return {
      scrollTop: wrap?.scrollTop ?? 0,
      scrollLeft: wrap?.scrollLeft ?? 0,
      scrollWidth: wrap?.scrollWidth ?? 0,
      clientWidth: wrap?.clientWidth ?? 0,
    };
  });
  console.log("Scroll state:", JSON.stringify(scrollState));

  // Log visible sheet info
  const sheetInfo = await page.evaluate(() => {
    const activeTab = document.querySelector(".xlsx-sheet-tab.active");
    const fileName = document.querySelector(".preview-file-name");
    const pinInfo = document.querySelector(".preview-pin-info");
    const sheetNameEl = document.querySelector(".preview-sheet-name");
    const pins = document.querySelectorAll(".xlsx-cell-pin");
    const pinsCurrent = document.querySelectorAll(".xlsx-cell-pin-current");
    const sourceItems = document.querySelectorAll(".preview-source-item");
    const sourceTexts = Array.from(sourceItems).map((el) => el.textContent);
    // Get pin cell details
    const pinCells = Array.from(pins).slice(0, 6).map((el) => {
      const rowNum = el.parentElement?.querySelector(".xlsx-sticky-row-num")?.textContent;
      const colIdx = el.cellIndex;
      const val = el.textContent?.trim().substring(0, 30);
      return { row: rowNum, col: colIdx, val };
    });
    return {
      activeSheet: activeTab?.textContent,
      fileName: fileName?.textContent,
      pinInfo: pinInfo?.textContent,
      sheetName: sheetNameEl?.textContent,
      pinCount: pins.length,
      pinCurrentCount: pinsCurrent.length,
      sourceCount: sourceItems.length,
      sourceTexts,
      pinCells,
    };
  });
  console.log("Preview state:", JSON.stringify(sheetInfo, null, 2));

  // Also check the last assistant message text
  const lastMsg = await page.evaluate(() => {
    const msgs = document.querySelectorAll(".assistant-msg");
    const last = msgs[msgs.length - 1];
    return last?.textContent?.substring(0, 500) || "No message found";
  });
  console.log("Last assistant msg:", lastMsg);

  await page.screenshot({ path: "screenshots/preview-test.png", fullPage: false });
  console.log("Screenshot saved");

  await browser.close();
})();
