import { expect, test, type Page } from '@playwright/test';

// The events map (2026-12-20): several cities as removable filters, zoom
// (buttons, double tap) for small cities on phones, a size that fits the
// screen, and hover that does not add elements (Safari flashed white).
// Needs the live API mode with mocked answers: E2E_LIVE_API=true.
test.skip(process.env.E2E_LIVE_API !== 'true', 'runs with E2E_LIVE_API=true');

const CITIES = [
  { key: 'de-hamburg', name: 'Hamburg', country: 'DE', latitude: 53.55, longitude: 9.99, count: 120, cities: ['Hamburg'] },
  { key: 'de-leipzig', name: 'Leipzig', country: 'DE', latitude: 51.34, longitude: 12.37, count: 60, cities: ['Leipzig'] },
  { key: 'de-zwickau', name: 'Zwickau', country: 'DE', latitude: 50.72, longitude: 12.49, count: 2, cities: ['Zwickau'] },
  { key: 'de-chemnitz', name: 'Chemnitz', country: 'DE', latitude: 50.83, longitude: 12.92, count: 3, cities: ['Chemnitz'] },
];

async function mockEvents(page: Page, sent: any[], delayMs = 0) {
  await page.route('**/graphql', async (route) => {
    const body = route.request().postDataJSON();
    sent.push(body);
    const op = body?.operationName;
    if (delayMs && op === 'GetEvents' && body?.variables?.extFilter?.cities) await new Promise((resolve) => setTimeout(resolve, delayMs));
    const picked: string[] = body?.variables?.extFilter?.cities ?? [];
    const total = picked.length ? CITIES.filter((city) => picked.includes(city.name)).reduce((sum, city) => sum + city.count, 0) : 185;
    const data =
      op === 'GetEvents' ? {
        events: { nodes: [], pageInfo: { totalCount: 0 }, search: null },
        externalEvents: { nodes: [], pageInfo: { hasNextPage: false, totalCount: total }, search: null },
      }
        : op === 'GetEventCities' ? { eventCities: { cities: CITIES, unplaced: 0 } }
          : op === 'GetRecommendedExternalEvents' ? { recommendedExternalEvents: [] }
            : {};
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
  });
}
const city = (page: Page, name: string) => page.getByRole('button', { name: new RegExp(`^${name}: `) });
const label = (page: Page, name: string) => page.getByTestId('events-map-label').filter({ hasText: new RegExp(`^${name} `) });

test('several cities are picked on the map and removed like filters', async ({ page }) => {
  const sent: any[] = [];
  await mockEvents(page, sent);
  await page.goto('/events');
  await page.getByTestId('events-view-map').click();
  await expect(page.getByTestId('events-map-city')).toHaveCount(4);

  // Hovering an unlabelled city shows its prepared label - no new element.
  const elements = await page.getByRole('group', { name: 'Map of events by city' }).locator('*').count();
  await city(page, 'Hamburg').hover();
  await expect(label(page, 'Hamburg')).toBeVisible();

  await city(page, 'Hamburg').click();
  await city(page, 'Leipzig').click({ force: true });
  await expect(page.getByTestId('events-city')).toHaveText(['Hamburg', 'Leipzig']);
  await expect.poll(() => sent.filter((body) => body.operationName === 'GetEvents').at(-1)?.variables?.extFilter?.cities).toEqual(['Hamburg', 'Leipzig']);
  await expect(page.getByTestId('events-found')).toContainText('180 events found in Hamburg and Leipzig');
  expect(await page.getByRole('group', { name: 'Map of events by city' }).locator('*').count()).toBe(elements);

  // Picking again removes; the chip's x removes too.
  await city(page, 'Leipzig').click({ force: true });
  await expect(page.getByTestId('events-city')).toHaveText(['Hamburg']);
  await page.getByRole('button', { name: 'Remove the city filter Hamburg' }).click();
  await expect(page.getByTestId('events-city')).toHaveCount(0);

  await city(page, 'Hamburg').click();
  await page.getByTestId('events-show-list').click();
  await expect(page.getByTestId('events-view-map')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('events-city')).toHaveText(['Hamburg']);
});

test('the map fits the screen and zooms in to the small cities', async ({ page }) => {
  await mockEvents(page, []);
  await page.goto('/events');
  await page.getByTestId('events-view-map').click();
  const map = page.getByRole('group', { name: 'Map of events by city' });
  await expect(page.getByTestId('events-map-city')).toHaveCount(4);
  const size = await map.boundingBox();
  expect(size!.width).toBeLessThanOrEqual(672 + 1);
  expect(size!.height).toBeLessThanOrEqual(page.viewportSize()!.height * 0.7 + 1);

  const viewBefore = await map.getAttribute('viewBox');
  await page.getByTestId('events-map-zoom-in').click();
  await page.getByTestId('events-map-zoom-in').click();
  expect(await map.getAttribute('viewBox')).not.toBe(viewBefore);
  // Double click zooms in further at the point; the reset button brings Europe back.
  await map.dblclick({ position: { x: 5, y: 5 } });
  await page.getByTestId('events-map-reset').click();
  expect(await map.getAttribute('viewBox')).toBe(viewBefore);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 740 }, hasTouch: true, isMobile: true });

  test('zooming separates small neighbouring cities so a finger can pick them', async ({ page }) => {
    await mockEvents(page, []);
    await page.goto('/events');
    await page.getByTestId('events-view-map').click();
    const map = page.getByRole('group', { name: 'Map of events by city' });
    await expect(page.getByTestId('events-map-city')).toHaveCount(4);
    expect((await map.boundingBox())!.width).toBeLessThanOrEqual(375);
    const centre = async (name: string) => {
      const box = (await city(page, name).locator('circle').nth(1).boundingBox())!;
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };
    const apart = async () => {
      const [a, b] = [await centre('Zwickau'), await centre('Chemnitz')];
      return Math.hypot(a.x - b.x, a.y - b.y);
    };
    const before = await apart();
    // Zoom in, drag Zwickau to the middle, zoom in further.
    await page.getByTestId('events-map-zoom-in').tap();
    const box = (await map.boundingBox())!;
    const from = await centre('Zwickau');
    await page.mouse.move(from.x, from.y + 30);
    await page.mouse.down();
    await page.mouse.move((from.x + box.x + box.width / 2) / 2, (from.y + 30 + box.y + box.height / 2) / 2, { steps: 4 });
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 30, { steps: 4 });
    await page.mouse.up();
    for (let i = 0; i < 2; i += 1) await page.getByTestId('events-map-zoom-in').tap();
    expect(await apart()).toBeGreaterThan(before * 6);
    await expect(label(page, 'Zwickau')).toBeVisible();
    const target = await centre('Zwickau');
    await page.touchscreen.tap(target.x, target.y);
    await expect(page.getByTestId('events-city')).toHaveText(['Zwickau']);
  });
});

// Picking a city reloads the count; the map must not move meanwhile (the
// count line used to vanish while loading, and Safari flashed the map).
test('the map stays in place while a picked city reloads the count', async ({ page }) => {
  await mockEvents(page, [], 1500);
  await page.goto('/events');
  await page.getByTestId('events-view-map').click();
  const map = page.getByRole('group', { name: 'Map of events by city' });
  await expect(page.getByTestId('events-map-city')).toHaveCount(4);
  await expect(page.getByTestId('events-found')).toContainText('185 events');
  const before = (await map.boundingBox())!;
  await city(page, 'Hamburg').click();
  await expect(page.getByTestId('events-found')).toHaveText('Counting events in Hamburg…');
  expect((await map.boundingBox())!.y).toBe(before.y);
  await expect(page.getByTestId('events-found')).toContainText('120 events found in Hamburg');
  expect((await map.boundingBox())!.y).toBe(before.y);
});

// Safari's Adaptive Dark Mode (27.3) recolours light pages; the map opts out
// with "only light" so its colours cannot change when a city is picked.
// Chromium has no such mode: this checks the opt-out, not Safari's painting.
test('the map opts out of automatic dark recolouring, before and after a pick', async ({ page }) => {
  await mockEvents(page, []);
  await page.goto('/events');
  await page.getByTestId('events-view-map').click();
  const map = page.getByRole('group', { name: 'Map of events by city' });
  const scheme = () => map.evaluate((element) => getComputedStyle(element).colorScheme.split(' ').sort().join(' '));
  expect(await scheme()).toBe('light only');
  await city(page, 'Hamburg').click();
  await expect(page.getByTestId('events-city')).toHaveText(['Hamburg']);
  expect(await scheme()).toBe('light only');
});
