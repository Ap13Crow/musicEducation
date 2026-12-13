import { expect, test, type Page } from '@playwright/test';

// The configurator's blocks must share one column layout at every desktop
// width, on its own page and inside the Library tab: steps 1-3 above the main
// column, step 4 above the order summary, and the questions inside the main
// column. Edges are compared in CSS pixels (1px tolerance for borders).

const OFFER = {"priceVersionId": "dpv-initial", "enabled": true, "countries": [{"code": "CH", "name": "Switzerland", "currency": "CHF"}], "skus": [{"sku": "CASSETTE", "kind": "MEDIA", "label": "Cassette", "description": "Both sides, up to 2 × 45 minutes.", "appliesTo": null, "prices": [{"currency": "CHF", "amountCents": 3400}]}, {"sku": "VINYL_LP", "kind": "MEDIA", "label": "Vinyl LP (12\")", "description": "Both sides, wet-cleaned before transfer.", "appliesTo": null, "prices": [{"currency": "CHF", "amountCents": 3400}]}, {"sku": "VINYL_SINGLE", "kind": "MEDIA", "label": "Vinyl single / EP (7\"–10\")", "description": "Both sides, wet-cleaned before transfer.", "appliesTo": null, "prices": [{"currency": "CHF", "amountCents": 1700}]}, {"sku": "SHELLAC_78", "kind": "MEDIA", "label": "78 rpm shellac record", "description": "Both sides, played with a matched stylus.", "appliesTo": null, "prices": [{"currency": "CHF", "amountCents": 2800}]}, {"sku": "AUDIO_CD", "kind": "MEDIA", "label": "Audio CD", "description": "Secure lossless rip with track names.", "appliesTo": null, "prices": [{"currency": "CHF", "amountCents": 900}]}, {"sku": "CASSETTE_LONG", "kind": "MEDIA_OPTION", "label": "Long cassette (up to 2 × 60 minutes)", "description": "Surcharge per long tape.", "appliesTo": "CASSETTE", "prices": [{"currency": "CHF", "amountCents": 900}]}, {"sku": "RESTORATION", "kind": "ITEM_OPTION", "label": "Hand restoration", "description": "Clicks, hiss and crackle removed by an engineer.", "appliesTo": null, "prices": [{"currency": "CHF", "amountCents": 1300}]}, {"sku": "REMASTER", "kind": "ITEM_OPTION", "label": "Engineer remaster", "description": "Logic Pro mastering: tone, level, dynamics and album flow.", "appliesTo": null, "prices": [{"currency": "CHF", "amountCents": 4500}]}, {"sku": "USB_STICK", "kind": "ORDER_OPTION", "label": "USB stick (64 GB)", "description": "All your files, sent with your originals.", "appliesTo": null, "prices": [{"currency": "CHF", "amountCents": 1800}]}, {"sku": "CD_COPY", "kind": "ORDER_OPTION", "label": "Audio CD copy", "description": "Per disc, sent with your originals.", "appliesTo": null, "prices": [{"currency": "CHF", "amountCents": 900}]}, {"sku": "HANDLING", "kind": "FEE", "label": "Care and handling", "description": "Packing check, condition report and safe storage.", "appliesTo": null, "prices": [{"currency": "CHF", "amountCents": 1400}]}, {"sku": "CUSTOM_HOUR", "kind": "INFO", "label": "Custom studio work", "description": "Per hour, quoted on request.", "appliesTo": null, "prices": [{"currency": "CHF", "amountCents": 8900}]}], "rules": {"discountTiers": [{"minItems": 10, "percent": 10}, {"minItems": 25, "percent": 15}, {"minItems": 50, "percent": 20}]}};

async function mockApi(page: Page) {
  await page.route('**/graphql', async (route) => {
    const body = route.request().postDataJSON();
    const data: Record<string, unknown> =
      body?.operationName === 'DigitisationOffer' ? { digitisationOffer: OFFER }
        : body?.operationName === 'DigitisationOpen' ? { digitisationOffer: { priceVersionId: OFFER.priceVersionId, enabled: true } }
          : body?.operationName === 'DigitisationPolicies' ? { digitisationPolicies: [] }
            : {};
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
  });
}

const edges = (page: Page, testId: string) =>
  page.getByTestId(testId).evaluate((element) => {
    const box = element.getBoundingClientRect();
    return { left: box.left, right: box.right };
  });

for (const path of ['/library/digitise', '/library?tab=digitise']) {
  for (const width of [1100, 1280, 1512, 1920]) {
    test(`digitise blocks share one column layout - ${path} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 1000 });
      await mockApi(page);
      await page.goto(path);
      await expect(page.getByTestId('digitise-main')).toBeVisible();

      const steps = await Promise.all([1, 2, 3, 4].map((n) => edges(page, `digitise-step-${n}`)));
      const main = await edges(page, 'digitise-main');
      const summary = await edges(page, 'digitise-summary-column');
      const questions = await edges(page, 'digitise-questions');

      expect(Math.abs(steps[0].left - main.left)).toBeLessThanOrEqual(1);
      expect(Math.abs(steps[2].right - main.right)).toBeLessThanOrEqual(1);
      expect(Math.abs(steps[3].left - summary.left)).toBeLessThanOrEqual(1);
      expect(Math.abs(steps[3].right - summary.right)).toBeLessThanOrEqual(1);
      expect(Math.abs(questions.left - main.left)).toBeLessThanOrEqual(1);
      expect(Math.abs(questions.right - main.right)).toBeLessThanOrEqual(1);
    });
  }
}

// Phones: the order is a bar fixed to the bottom of the screen (total and
// checkout), never a block in the page flow after the questions or footer.
for (const path of ['/library/digitise', '/library?tab=digitise']) {
  test(`digitise order stays at the bottom of the screen on a phone - ${path}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockApi(page);
    await page.addInitScript(() => {
      try {
        window.localStorage.setItem('mmc-digitise-draft', JSON.stringify({ country: 'CH', media: { CASSETTE: { quantity: 2, restoration: 0, remaster: 0, long: 0 } }, usbStick: false, cdCopies: 0, originals: 'RETURN' }));
      } catch { /* storage blocked */ }
    });
    await page.route('**/graphql', async (route) => {
      const body = route.request().postDataJSON();
      if (body?.operationName !== 'DigitisationQuote') return route.fallback();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ data: { digitisationQuote: {
          priceVersionId: OFFER.priceVersionId, currency: 'CHF', itemCount: 2, discountPercent: 0, discountCents: 0, totalCents: 8200, unavailable: [],
          lines: [{ sku: 'CASSETTE', label: 'Cassette', quantity: 2, unitCents: 3400, totalCents: 6800, discountable: true }, { sku: 'CARE_HANDLING', label: 'Care and handling', quantity: 1, unitCents: 1400, totalCents: 1400, discountable: false }],
          nextTier: { minItems: 10, percent: 10, itemsToGo: 8 },
        } } }),
      });
    });
    await page.goto(path);
    await expect(page.getByTestId('digitise-main')).toBeVisible();

    // The desktop column is not shown; the bar is on screen at the top...
    await expect(page.getByTestId('digitise-summary-column')).toBeHidden();
    const bar = page.getByTestId('digitise-order-bar');
    await expect(bar).toBeInViewport();
    // ...and still at the very bottom of the page, below the footer.
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await expect(bar).toBeInViewport();
    const barBox = await bar.boundingBox();
    expect(Math.round(barBox!.y + barBox!.height)).toBe(844);
    // The end of the site footer is not hidden under the bar.
    const footerEnd = await page.getByTestId('site-footer-end').boundingBox();
    expect(footerEnd!.y + footerEnd!.height).toBeLessThanOrEqual(barBox!.y);

    // The questions follow the form directly.
    const main = await page.getByTestId('digitise-main').boundingBox();
    const questions = await page.getByTestId('digitise-questions').boundingBox();
    expect(questions!.y).toBeGreaterThan(main!.y + main!.height);

    // Tapping the bar opens the whole order with its total and checkout.
    await page.getByTestId('digitise-order-toggle').click();
    const sheet = page.getByTestId('digitise-summary-sheet');
    await expect(sheet).toBeInViewport();
    await expect(sheet.getByTestId('digitise-total-mobile')).toHaveText(/82/);
    await expect(sheet.getByTestId('digitise-continue-mobile')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
  });
}
