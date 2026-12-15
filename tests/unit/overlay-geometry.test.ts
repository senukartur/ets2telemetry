import {expect, it} from 'vitest';
import type {OverlaySectionId, OverlaySections} from '../../packages/contracts/src';
import {overlayBounds as boundsFor, overlaySize as sizeIn, overlayWindowSize as windowSizeFor, placementFromBounds as placementFor, placeSize, surfaceHeightDip, type DipRect} from '../../apps/desktop/src/overlay-geometry';
import {DEFAULT_OVERLAY_PLACEMENTS} from '../../apps/desktop/src/overlay-placement';
import {DEFAULT_OVERLAY_SECTIONS, OVERLAY_PRESETS, OVERLAY_SECTION_IDS} from '../../apps/desktop/src/overlay-sections';

// REG-016 partial: per-layout placement inside the game's client area in DIP (ET-012a decision L10). The worked
// examples are hand-computed from the plan's geometry table, not produced by the implementation.
// Current model: the saved scale maps to zoom = setting x 0.7. Strip width is
// floor(client width - 32) at every setting, at least round(480 x zoom).
// With 18 sections and both status rows, Card needs 46 + 24 x 20 = 526 CSS px of content,
// Cluster needs 36 + 21 x 16 = 372, and HUD needs 20 + 24 x 20 = 500.
// At zoom 0.7 their windows are 210 x 371, 308 x 263 and 224 x 350 DIP, including snapped borders.
// Strip uses two 112 px tags, section maxima and a 190 px status group with 14 px gaps.
// At 1280 DIP its CSS width is 1828 and inner width 1801: rows end at cargo (1756), game time (1704),
// and the status group after both breaks (518). Three 38 px rows need ceil(114 x 0.7 + 2) = 82 DIP.
const client = (x: number, y: number, width: number, height: number): DipRect => ({x, y, width, height});
/** The older hand-computed geometry examples use the eighteen sections before cargo damage. */
const LEGACY_SECTIONS = {...DEFAULT_OVERLAY_SECTIONS, 'cargo-damage': false};
const WITHOUT_REST = {...LEGACY_SECTIONS, 'rest-state': false};
const WITHOUT_LIMIT = {...WITHOUT_REST, 'speed-limit': false};
/** The fifteen sections of before ET-071 (cruise control and the speed limit off). */
const WITHOUT_CRUISE = {...WITHOUT_LIMIT, 'cruise-control': false};
/** The fourteen sections of before ET-052 (the next mandatory break, cruise control and the speed limit off). */
const WITHOUT_BREAK = {...WITHOUT_CRUISE, 'mandatory-break': false};
const only = (...ids: OverlaySectionId[]): OverlaySections =>
  Object.freeze(Object.fromEntries(OVERLAY_SECTION_IDS.map(id => [id, ids.includes(id)])) as Record<OverlaySectionId, boolean>);
const SPEED_ONLY = only('speed');
/** The owner's 2560 × 1440 physical game client at 150%, {1706.67, 240, 1706.67, 960} DIP. */
const OWNER_CLIENT = client(2560 / 1.5, 240, 2560 / 1.5, 960);
const LAYOUTS = ['strip', 'card', 'cluster', 'hud'] as const;
const overlayBounds = (layout: Parameters<typeof boundsFor>[0], area: DipRect, placement?: Parameters<typeof boundsFor>[2], sections = LEGACY_SECTIONS as OverlaySections) =>
  boundsFor(layout, area, placement, sections);
const overlaySize = (layout: Parameters<typeof sizeIn>[0], area: DipRect, scale: number, sections = LEGACY_SECTIONS as OverlaySections) =>
  sizeIn(layout, area, scale, sections);
const overlayWindowSize = (layout: Parameters<typeof windowSizeFor>[0], scale: number, sections = LEGACY_SECTIONS as OverlaySections) =>
  windowSizeFor(layout, scale, sections);
const placementFromBounds = (layout: Parameters<typeof placementFor>[0], area: DipRect, bounds: DipRect, previous: Parameters<typeof placementFor>[3],
  sections = LEGACY_SECTIONS as OverlaySections, size?: Parameters<typeof placementFor>[5]) => placementFor(layout, area, bounds, previous, sections, size);

it('reserves every section and the qualification row in the default windows (REG-016)', () => {
  // Card / Cluster / HUD reserve 550 / 393 / 524 content CSS px. With snapped borders at zoom .7,
  // their window heights are ceil(387), ceil(277.1) and ceil(366.8) DIP.
  expect(windowSizeFor('card', 1)).toEqual({width: 210, height: 387});
  expect(windowSizeFor('cluster', 1)).toEqual({width: 308, height: 278});
  expect(windowSizeFor('hud', 1)).toEqual({width: 224, height: 367});
  // At 800 DIP game width (768 DIP or 1097 px strip), the 100 px section pushes Game Time to a fifth row.
  expect(boundsFor('strip', client(100, 50, 800, 600))).toEqual({x: 116, y: 58, width: 768, height: 135});
});


it.each([
  {width: 1920, height: 1080, expectedWidth: 1888},
  {width: 3440, height: 1440, expectedWidth: 3408},
  {width: 2560 / 1.5, height: 960, expectedWidth: 1674}
])('fills the available game width at every scale in a $width DIP client', ({width, height, expectedWidth}) => {
  for (const scale of [0.5, 1, 1.1, 1.5, 2, 3]) {
    const size = overlaySize('strip', client(0, 0, width, height), scale);
    expect(size?.width).toBe(expectedWidth);
  }
});

// Card x = cx + cw - 226; Cluster y = cy + ch - 279.
it.each([
  // Strip: 1888 DIP, CSS 2697, inner 2670; rows end at distance driven (2548), then Hard Mode (1414): 56 DIP.
  {name: '1920 x 1080 at the origin', area: client(0, 0, 1920, 1080), strip: {x: 16, y: 8, width: 1888, height: 56},
    card: {x: 1694, y: 16, width: 210, height: 371}, cluster: {x: 16, y: 801, width: 308, height: 263}, hud: {x: 16, y: 16, width: 224, height: 350}},
  // Strip: 1248 DIP, CSS 1782, inner 1755; rows end at consumption 1442, deadline 1490, Hard Mode 956: three rows.
  {name: '1280 x 720 at the origin', area: client(0, 0, 1280, 720), strip: {x: 16, y: 8, width: 1248, height: 82},
    card: {x: 1054, y: 16, width: 210, height: 371}, cluster: {x: 16, y: 441, width: 308, height: 263}, hud: {x: 16, y: 16, width: 224, height: 350}},
  // Strip: 768 DIP, CSS 1097, inner 1070; rows end at fuel 1044, origin 1012, deadline 862, Hard Mode 956: four rows, 109 DIP.
  {name: '800 x 600 at (100, 50)', area: client(100, 50, 800, 600), strip: {x: 116, y: 58, width: 768, height: 109},
    card: {x: 674, y: 66, width: 210, height: 371}, cluster: {x: 116, y: 371, width: 308, height: 263}, hud: {x: 116, y: 66, width: 224, height: 350}},
  // Strip: 928 DIP, CSS 1325, inner 1298; row totals 1198, 1172, 1240, 264: four rows, 109 DIP.
  {name: 'a 960 x 540 area left of the primary display', area: client(-960, 0, 960, 540), strip: {x: -944, y: 8, width: 928, height: 109},
    card: {x: -226, y: 16, width: 210, height: 371}, cluster: {x: -944, y: 261, width: 308, height: 263}, hud: {x: -944, y: 16, width: 224, height: 350}}
])('places every layout for $name', ({area, strip, card, cluster, hud}) => {
  expect(overlayBounds('strip', area)).toEqual(strip);
  expect(overlayBounds('card', area)).toEqual(card);
  expect(overlayBounds('cluster', area)).toEqual(cluster);
  expect(overlayBounds('hud', area)).toEqual(hud);
});

it('hides the strip, card and HUD in a 360 x 295 area while the cluster still fits', () => {
  // Strip needs 368 DIP width; card, cluster and HUD need 403, 295 and 382 DIP height including margins.
  const area = client(0, 0, 360, 295);
  expect(overlayBounds('strip', area)).toBeUndefined();
  expect(overlayBounds('card', area)).toBeUndefined();
  // 16 + (295 - 32 - 263) = 16.
  expect(overlayBounds('cluster', area)).toEqual({x: 16, y: 16, width: 308, height: 263});
  expect(overlayBounds('cluster', client(0, 0, 360, 260))).toBeUndefined();
  expect(overlayBounds('hud', area)).toBeUndefined();
  expect(overlayBounds('hud', client(0, 0, 360, 381))).toBeUndefined();
  expect(overlayBounds('hud', client(0, 0, 360, 382))).toEqual({x: 16, y: 16, width: 224, height: 350});
});

it.each([
  // Minimum strip: 336 DIP, CSS 480, inner 453. Twelve 38 px rows need ceil(456 x 0.7 + 2) = 322 DIP.
  // Adding margins gives 368 x 338 DIP; a one-DIP deficit on either axis hides it.
  {layout: 'strip' as const, fits: client(0, 0, 368, 338), narrow: client(0, 0, 367, 338), short: client(0, 0, 368, 337)},
  // Every section: card 210 x 371, Cluster 308 x 263, HUD 224 x 350; add 32 DIP on each axis.
  {layout: 'card' as const, fits: client(0, 0, 242, 403), narrow: client(0, 0, 241, 403), short: client(0, 0, 242, 402)},
  {layout: 'cluster' as const, fits: client(0, 0, 340, 295), narrow: client(0, 0, 339, 295), short: client(0, 0, 340, 294)},
  {layout: 'hud' as const, fits: client(0, 0, 256, 382), narrow: client(0, 0, 255, 382), short: client(0, 0, 256, 381)}
])('applies the exact fit threshold of the $layout layout', ({layout, fits, narrow, short}) => {
  expect(overlayBounds(layout, fits)).toBeDefined();
  expect(overlayBounds(layout, narrow)).toBeUndefined();
  expect(overlayBounds(layout, short)).toBeUndefined();
});

it('applies the fit threshold of a strip with speed only', () => {
  // Speed only is 112 + 112 + 140 with two gaps = 392 of the minimum's 453 inner CSS px; the fixed indicator reaches 566, so
  // it takes a second row: ceil(76 × 0.7 + 2) = ceil(55.2) = 56, plus 16 = 72 (one row, 29 and 45, before).
  const placement = DEFAULT_OVERLAY_PLACEMENTS.strip;
  expect(overlayBounds('strip', client(0, 0, 368, 72), placement, SPEED_ONLY)).toEqual({x: 16, y: 8, width: 336, height: 56});
  expect(overlayBounds('strip', client(0, 0, 367, 72), placement, SPEED_ONLY)).toBeUndefined();
  expect(overlayBounds('strip', client(0, 0, 368, 71), placement, SPEED_ONLY)).toBeUndefined();
});

it('rounds fractional DIP positions and floors the strip width', () => {
  // 1.5 scaling of an odd physical rectangle produces fractional DIP coordinates. The strip is floor(1247.33) = 1247 wide,
  // CSS width floor(1781.43) = 1781, inner 1754: ET-052 three rows (the break would reach 1868), where there were two.
  // x = round(−623.33 + 0.5 × 0.33) = −623, y = round(18.67) = 19.
  const area = client(-639.3333, 10.6667, 1279.3333, 719.3333);
  expect(overlayBounds('strip', area)).toEqual({x: -623, y: 19, width: 1247, height: 82});
  // Card x = round(−639.3333 + 16 + 1037.3333) = 414; ET-071: cluster y = round(10.6667 + 16 + (719.3333 − 32 − 232)) = round(482) = 482.
  expect(overlayBounds('card', area)).toEqual({x: 414, y: 27, width: 210, height: 371});
  expect(overlayBounds('cluster', area)).toEqual({x: -623, y: 451, width: 308, height: 263});
  expect(overlayBounds('hud', area)).toEqual({x: -623, y: 27, width: 224, height: 350});
});

it('keeps every placed layout inside its client area', () => {
  for (const area of [client(0, 0, 1920, 1080), client(-2560, -300, 2560, 1440), client(13.5, 7.25, 640.75, 480.5), client(0, 0, 472, 252),
    client(0, 0, 472, 299)]) {
    for (const layout of LAYOUTS) {
      const bounds = overlayBounds(layout, area);
      if (!bounds) continue;
      expect(bounds.x).toBeGreaterThanOrEqual(Math.floor(area.x));
      expect(bounds.y).toBeGreaterThanOrEqual(Math.floor(area.y));
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(Math.ceil(area.x + area.width));
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(Math.ceil(area.y + area.height));
    }
  }
});

it.each([
  ['a zero width', client(0, 0, 0, 1080)],
  ['a negative height', client(0, 0, 1920, -1)],
  ['a non-finite position', client(Number.NaN, 0, 1920, 1080)],
  ['an infinite size', client(0, 0, Number.POSITIVE_INFINITY, 1080)]
])('hides every layout for %s', (_name, area) => {
  for (const layout of LAYOUTS) expect(overlayBounds(layout, area)).toBeUndefined();
});

// ET-012b placements (decisions M3 and M4). Hand-computed: left = round(x + margin + fraction × free width), where the
// free width is the client width minus both margins and the window; the same for the top.
it.each([
  {name: '1920 x 1080 at the origin', area: client(0, 0, 1920, 1080)},
  {name: '1280 x 720 at the origin', area: client(0, 0, 1280, 720)},
  {name: 'a 960 x 540 area left of the primary display', area: client(-960, 0, 960, 540)},
  {name: 'fractional DIP coordinates', area: client(-639.3333, 10.6667, 1279.3333, 719.3333)}
])('reproduces the ET-012a anchors with the default placements for $name', ({area}) => {
  for (const layout of LAYOUTS)
    expect(overlayBounds(layout, area, DEFAULT_OVERLAY_PLACEMENTS[layout])).toEqual(overlayBounds(layout, area));
  expect(DEFAULT_OVERLAY_PLACEMENTS).toEqual({strip: {x: 0.5, y: 0, scale: 1}, card: {x: 1, y: 0, scale: 1}, cluster: {x: 0, y: 1, scale: 1}, hud: {x: 0, y: 0, scale: 1}});
});

// The plan's table with every section at the settings 0.5, 1, 1.5, 2 and 3 (zoom 0.35, 0.7, 1.05, 1.4 and 2.1):
// width round(nominal width × zoom), height max(round(nominal height × zoom), ceil(content × zoom + 2 × border × max(1, zoom))).
// For the 18-section fixture, the outer CSS reserves are 528 (Card), 374 (Cluster) and 500 (HUD).
const ROW_LAYOUT_TABLE = [
  {scale: 0.5, card: {width: 105, height: 187}, cluster: {width: 154, height: 133}, hud: {width: 112, height: 175}},
  {scale: 1, card: {width: 210, height: 371}, cluster: {width: 308, height: 263}, hud: {width: 224, height: 350}},
  {scale: 1.5, card: {width: 315, height: 555}, cluster: {width: 462, height: 393}, hud: {width: 336, height: 525}},
  {scale: 2, card: {width: 420, height: 740}, cluster: {width: 616, height: 524}, hud: {width: 448, height: 700}},
  {scale: 3, card: {width: 630, height: 1109}, cluster: {width: 924, height: 786}, hud: {width: 672, height: 1050}}
];
it.each(ROW_LAYOUT_TABLE)('sizes the card, cluster and HUD at the setting $scale from its zoom', ({scale, card, cluster, hud}) => {
  const area = client(0, 0, 1920, 1200);
  expect(overlaySize('card', area, scale)).toEqual(card);
  expect(overlaySize('cluster', area, scale)).toEqual(cluster);
  expect(overlaySize('hud', area, scale)).toEqual(hud);
  expect(overlayWindowSize('card', scale)).toEqual(card);
  expect(overlayWindowSize('cluster', scale)).toEqual(cluster);
  expect(overlayWindowSize('hud', scale)).toEqual(hud);
});

it('keeps the fixed status rows when driving sections are disabled', () => {
  const area = client(0, 0, 1920, 1080);
  expect(overlaySize('card', area, 1)).toEqual({width: 210, height: 371});
  expect(overlaySize('cluster', area, 1)).toEqual({width: 308, height: 263});
  expect(overlaySize('hud', area, 1)).toEqual({width: 224, height: 350});
  expect(overlaySize('card', area, 1, WITHOUT_LIMIT)).toEqual({width: 210, height: 337});
  expect(overlaySize('cluster', area, 1, WITHOUT_LIMIT)).toEqual({width: 308, height: 248});
  expect(overlaySize('hud', area, 1, WITHOUT_LIMIT)).toEqual({width: 224, height: 317});
  expect(overlaySize('card', area, 1, WITHOUT_CRUISE)).toEqual({width: 210, height: 320});
  expect(overlaySize('cluster', area, 1, WITHOUT_CRUISE)).toEqual({width: 308, height: 233});
  expect(overlaySize('hud', area, 1, WITHOUT_CRUISE)).toEqual({width: 224, height: 300});
  expect(overlaySize('card', area, 1, WITHOUT_BREAK)).toEqual({width: 210, height: 303});
  expect(overlaySize('cluster', area, 1, WITHOUT_BREAK)).toEqual({width: 308, height: 219});
  expect(overlaySize('hud', area, 1, WITHOUT_BREAK)).toEqual({width: 224, height: 283});
});

it.each([
  // Every section in 1920 x 1080: 1888 DIP wide at every scale, rows at CSS width floor(width / zoom).
  // 0.5: inner width 5364 holds the full 3976 CSS px line in one row: ceil(13.3 + 2) = 16 DIP.
  {scale: 0.5, size: {width: 1888, height: 16}},
  // 1.1 (zoom 0.77): CSS width 2451, inner 2424; two rows need ceil(76 x 0.77 + 2) = 61 DIP.
  {scale: 1.1, size: {width: 1888, height: 61}},
  // 1.5 (zoom 1.05): CSS width 1798, inner 1772; three rows need ceil(119.7 + 2.1) = 122 DIP.
  {scale: 1.5, size: {width: 1888, height: 122}},
  // 2 (zoom 1.4): inner 1322; row totals 1198, 1172, 1240, 264: ceil(212.8 + 2.8) = 216 DIP.
  {scale: 2, size: {width: 1888, height: 216}},
  // 3 (zoom 2.1): inner 873; row totals 840, 588, 614, 862, 842, 100: ceil(478.8 + 4.2) = 483 DIP.
  {scale: 3, size: {width: 1888, height: 483}}
])('sizes the strip with every section at the setting $scale to $size.width x $size.height', ({scale, size}) => {
  expect(overlaySize('strip', client(0, 0, 1920, 1080), scale)).toEqual(size);
});

it('keeps the snapped one-device-pixel border inside the strip below zoom 1', () => {
  // Speed only at 0.5: one 13.3 DIP row plus two 1 DIP borders, rounded up to 16.
  expect(overlaySize('strip', client(0, 0, 1920, 1080), 0.5, SPEED_ONLY)).toEqual({width: 1888, height: 16});
  // A 749 x 600 client at the setting 1 gives a 717 DIP strip, CSS width floor(1024.29) = 1024. Cargo, origin and
  // distance driven with two tags take 998 CSS px, more than the snapped inner width floor(1024 − 2 × 1.4286 − 24) = 997
  // (998 with an unsnapped 1 px border), so two rows: ceil(38 × 2 × 0.7 + 2) = ceil(55.2) = 56 high.
  const sections = only('cargo', 'origin', 'distance-driven');
  expect(overlaySize('strip', client(0, 0, 749, 600), 1, sections)).toEqual({width: 717, height: 56});
});

it('rounds a scaled strip height up, never down', () => {
  // Speed only at 1.8 (zoom 1.26): one row, 47.88 + 2.52 = 50.4, so 51; a rounded height of 50 would clip it.
  expect(overlaySize('strip', client(0, 0, 1920, 1080), 1.8, SPEED_ONLY)).toEqual({width: 1888, height: 51});
});

it.each([
  // The card's 528 CSS px reserve at zoom 1.05 needs 555 DIP plus margins, so the client must be 347 x 587.
  {layout: 'card' as const, scale: 1.5, fits: client(0, 0, 347, 587), narrow: client(0, 0, 346, 587), short: client(0, 0, 347, 586)},
  // The strip at 2 (zoom 1.4) needs round(480 × 1.4) + 32 = 704 wide; its CSS width is then 480 and its inner width 454,
  // where every section needs ten rows and ET-070's indicator an eleventh (478 > 454), and ET-071's cruise control a twelfth
  // (see the minimum above): ceil(638.4 + 2.8) + 16 = 658 high (604 before).
  // Speed only needs two rows with it (506 > 454): ceil(106.4 + 2.8) + 16 = 126.
  {layout: 'strip' as const, scale: 2, fits: client(0, 0, 704, 658), narrow: client(0, 0, 703, 658), short: client(0, 0, 704, 657)},
  {layout: 'strip' as const, scale: 2, sections: SPEED_ONLY, fits: client(0, 0, 704, 126), narrow: client(0, 0, 703, 126), short: client(0, 0, 704, 125)},
  // The strip at 0.5 (zoom 0.35) needs round(480 × 0.35) + 32 = 200 wide. Its CSS width 480 with 2.857 CSS px borders
  // leaves an inner width of floor(450.29) = 450, where every section needs ten rows, the indicator an eleventh and ET-071's
  // cruise control a twelfth: ceil(159.6 + 2) + 16 = 178 high (165 before). Speed only needs two rows: ceil(26.6 + 2) + 16 = 45.
  {layout: 'strip' as const, scale: 0.5, fits: client(0, 0, 200, 178), narrow: client(0, 0, 199, 178), short: client(0, 0, 200, 177)},
  {layout: 'strip' as const, scale: 0.5, sections: SPEED_ONLY, fits: client(0, 0, 200, 45), narrow: client(0, 0, 199, 45), short: client(0, 0, 200, 44)}
])('applies the scaled fit threshold of the $layout layout at $scale', ({layout, scale, sections, fits, narrow, short}) => {
  const placement = {x: 0, y: 0, scale};
  expect(overlayBounds(layout, fits, placement, sections)).toBeDefined();
  expect(overlayBounds(layout, narrow, placement, sections)).toBeUndefined();
  expect(overlayBounds(layout, short, placement, sections)).toBeUndefined();
});

it.each([
  // Driving-only: the base line is 998 CSS px, with Hard Mode/qualification 1202, cruise 1356, and the speed limit 1402.
  // At zoom 0.7 a 1001 DIP strip has CSS width 1430 and inner 1403, so one row fits. At 1000 DIP, CSS 1428
  // leaves inner 1401 and needs two rows. The 928/915/914/883/882 DIP cases below therefore all need two rows.
  {name: 'driving-only in 800 x 600', sections: OVERLAY_PRESETS['driving-only'], area: client(0, 0, 800, 600), bounds: {x: 16, y: 8, width: 768, height: 56}},
  {name: 'driving-only in 960 x 540', sections: OVERLAY_PRESETS['driving-only'], area: client(0, 0, 960, 540), bounds: {x: 16, y: 8, width: 928, height: 56}},
  {name: 'driving-only in 1280 x 720', sections: OVERLAY_PRESETS['driving-only'], area: client(0, 0, 1280, 720), bounds: {x: 16, y: 8, width: 1248, height: 29}},
  {name: 'driving-only at the 1001 DIP one-row threshold', sections: OVERLAY_PRESETS['driving-only'], area: client(0, 0, 1033, 600), bounds: {x: 16, y: 8, width: 1001, height: 29}},
  {name: 'driving-only one DIP below the one-row threshold', sections: OVERLAY_PRESETS['driving-only'], area: client(0, 0, 1032, 600), bounds: {x: 16, y: 8, width: 1000, height: 56}},
  {name: 'driving-only in 947 x 600', sections: OVERLAY_PRESETS['driving-only'], area: client(0, 0, 947, 600), bounds: {x: 16, y: 8, width: 915, height: 56}},
  {name: 'driving-only in 946 x 600', sections: OVERLAY_PRESETS['driving-only'], area: client(0, 0, 946, 600), bounds: {x: 16, y: 8, width: 914, height: 56}},
  {name: 'driving-only in 915 x 600', sections: OVERLAY_PRESETS['driving-only'], area: client(0, 0, 915, 600), bounds: {x: 16, y: 8, width: 883, height: 56}},
  {name: 'driving-only in 914 x 600', sections: OVERLAY_PRESETS['driving-only'], area: client(0, 0, 914, 600), bounds: {x: 16, y: 8, width: 882, height: 56}},
  {name: 'driving-only in 807 x 600', sections: OVERLAY_PRESETS['driving-only'], area: client(0, 0, 807, 600), bounds: {x: 16, y: 8, width: 775, height: 56}},
  {name: 'driving-only in 728 x 600', sections: OVERLAY_PRESETS['driving-only'], area: client(0, 0, 728, 600), bounds: {x: 16, y: 8, width: 696, height: 56}},
  // Job-focus fits one row at 1888 DIP (inner CSS width 2670); at 768 DIP it needs two.
  {name: 'job-focus in 1920 x 1080', sections: OVERLAY_PRESETS['job-focus'], area: client(0, 0, 1920, 1080), bounds: {x: 16, y: 8, width: 1888, height: 29}},
  {name: 'job-focus in 800 x 600', sections: OVERLAY_PRESETS['job-focus'], area: client(0, 0, 800, 600), bounds: {x: 16, y: 8, width: 768, height: 56}}
])('sizes the strip for its enabled sections: $name', ({sections, area, bounds}) => {
  expect(overlayBounds('strip', area, DEFAULT_OVERLAY_PLACEMENTS.strip, sections)).toEqual(bounds);
});

it.each([
  // round(1280 × max(1, setting)) wide, rows at floor(width / zoom): CSS 3657 at 0.5, 1828 from 1 to 3, where ET-052
  // needs three rows (inner 1801 to 1802 against the 1868 the break's row would reach) and fourteen sections needed two.
  // ET-071: at 0.5 the 3674 CSS px line no longer fits the inner 3627, so two rows: ceil(26.6 + 2) = 29 (one row, 16, before).
  {scale: 0.5, size: {width: 1280, height: 29}},
  {scale: 0.5, sections: WITHOUT_CRUISE, size: {width: 1280, height: 29}},
  // ceil(114 × 0.7 + 2) = ceil(81.8) = 82.
  {scale: 1, size: {width: 1280, height: 82}},
  {scale: 1, sections: OVERLAY_PRESETS['driving-only'], size: {width: 1280, height: 29}},
  // ceil(114 × 1.05 + 2.1) = ceil(121.8) = 122.
  {scale: 1.5, size: {width: 1920, height: 122}},
  // ceil(114 × 1.4 + 2.8) = ceil(162.4) = 163.
  {scale: 2, size: {width: 2560, height: 163}},
  // ceil(114 × 2.1 + 4.2) = ceil(243.6) = 244.
  {scale: 3, size: {width: 3840, height: 244}}
])('creates the strip window at $size.width x $size.height for the setting $scale', ({scale, sections, size}) => {
  expect(overlayWindowSize('strip', scale, sections)).toEqual(size);
});

it('shows the old visual references: the earlier 70% and 100% strips', () => {
  // ET-045d's strip at scale 0.7 was round(1280 × 0.7) = 896 wide at CSS width 1280 (inner 1253, three rows,
  // ceil(79.8 + 2) = 82) and at scale 1 1280 × 116 (inner 1254, three rows). The new 100% keeps the 70% text size but,
  // by D5, the full 1280 DIP width: two rows, 1280 × 56 with fourteen sections and, with ET-052's fifteenth, three rows, 1280 × 82.
  // ET-070: the Hard Mode indicator takes the break's place without it (the second row ends at game time, 1704 + 114 = 1818 >
  // 1801), so fourteen sections need three rows too.
  expect(overlayWindowSize('strip', 1)).toEqual({width: 1280, height: 82});
  expect(overlayWindowSize('strip', 1, WITHOUT_BREAK)).toEqual({width: 1280, height: 82});
});

// At scale 1, use the larger of the nominal floor and the CSS reserve at zoom .7 plus snapped borders.
const WITHOUT_DRIVEN = {...WITHOUT_BREAK, 'distance-driven': false};
const WITHOUT_RANGE_AND_DRIVEN = {...WITHOUT_DRIVEN, range: false};
const ALSO_WITHOUT_GAME_TIME = {...WITHOUT_RANGE_AND_DRIVEN, 'game-time': false};
it.each([
  {name: 'every section (card 528, cluster 374, HUD 500)', sections: LEGACY_SECTIONS, card: 371, cluster: 263, hud: 350},
  {name: 'every section but the speed limit (card 480, cluster 353, HUD 452)', sections: WITHOUT_LIMIT, card: 337, cluster: 248, hud: 317},
  {name: 'every section but cruise control and the speed limit (card 456, cluster 332, HUD 428)', sections: WITHOUT_CRUISE, card: 320, cluster: 233, hud: 300},
  {name: 'every section but the break (card 432, cluster 311, HUD 404)', sections: WITHOUT_BREAK, card: 303, cluster: 219, hud: 283},
  {name: 'without distance driven (card 408, cluster 290, HUD 380)', sections: WITHOUT_DRIVEN, card: 287, cluster: 204, hud: 266},
  {name: 'without range and distance driven (card 384, cluster 269, HUD 356)', sections: WITHOUT_RANGE_AND_DRIVEN, card: 270, cluster: 189, hud: 250},
  {name: 'also without game time (card 360, cluster 248, HUD 332)', sections: ALSO_WITHOUT_GAME_TIME, card: 253, cluster: 175, hud: 233},
  {name: 'job-focus (card 264, cluster 185, HUD 236)', sections: OVERLAY_PRESETS['job-focus'], card: 252, cluster: 154, hud: 224},
  {name: 'driving-only (card 264, cluster 143, HUD 236)', sections: OVERLAY_PRESETS['driving-only'], card: 252, cluster: 154, hud: 224},
  {name: 'speed only (card 120, cluster 80, HUD 92)', sections: only('speed'), card: 252, cluster: 154, hud: 224}
])('creates the card, cluster and HUD windows for $name at their reserved height, never below nominal', ({sections, card, cluster, hud}) => {
  expect(overlayWindowSize('card', 1, sections)).toEqual({width: 210, height: card});
  expect(overlayWindowSize('cluster', 1, sections)).toEqual({width: 308, height: cluster});
  expect(overlayWindowSize('hud', 1, sections)).toEqual({width: 224, height: hud});
});

it('keeps the exact nominal geometry of the presets that fit it', () => {
  const area = client(0, 0, 1920, 1080);
  for (const preset of ['job-focus', 'driving-only'] as const) {
    const sections = OVERLAY_PRESETS[preset];
    expect(overlayBounds('card', area, DEFAULT_OVERLAY_PLACEMENTS.card, sections)).toEqual({x: 1694, y: 16, width: 210, height: 252});
    expect(overlayBounds('cluster', area, DEFAULT_OVERLAY_PLACEMENTS.cluster, sections)).toEqual({x: 16, y: 910, width: 308, height: 154});
    expect(overlayBounds('hud', area, DEFAULT_OVERLAY_PLACEMENTS.hud, sections)).toEqual({x: 16, y: 16, width: 224, height: 224});
    // At 1.5 (zoom 1.05) every preset stays round(nominal × 1.05): 315 × 378, 462 × 231 and 336 × 336.
    expect(overlaySize('card', area, 1.5, sections)).toEqual({width: 315, height: 378});
    expect(overlaySize('cluster', area, 1.5, sections)).toEqual({width: 462, height: 231});
    expect(overlaySize('hud', area, 1.5, sections)).toEqual({width: 336, height: 336});
  }
});

it('keeps the nominal size only at the zooms where the reserved rows fit it', () => {
  // Eleven sections plus two status rows give content 46 + 24 × 13 = 358, so 360 with the border, exactly the card's
  // nominal height at zoom 1 and above. At 1.5 (zoom 1.05): ceil(375.9 + 2.1) = 378 = round(378). Below zoom 1 the border
  // stays one DIP: at 1 (zoom 0.7) ceil(250.6 + 2) = 253, not round(252); at 0.5 (zoom 0.35) ceil(125.3 + 2) = 128, not
  // round(126). At 1.6 (zoom 1.12): ceil(400.96 + 2.24 = 403.2) = 404, not round(403.2) = 403.
  const area = client(0, 0, 1920, 1080);
  expect(overlaySize('card', area, 1.5, ALSO_WITHOUT_GAME_TIME)).toEqual({width: 315, height: 378});
  expect(overlaySize('card', area, 1, ALSO_WITHOUT_GAME_TIME)).toEqual({width: 210, height: 253});
  expect(overlaySize('card', area, 0.5, ALSO_WITHOUT_GAME_TIME)).toEqual({width: 105, height: 128});
  expect(overlaySize('card', area, 1.6, ALSO_WITHOUT_GAME_TIME)).toEqual({width: 336, height: 404});
});

it('computes a surface height with the border snapped to one device pixel below zoom 1', () => {
  // Strip, three rows at zoom 1.1: 118.8 + 2.2 = 121 (the epsilon keeps binary noise from making it 122).
  expect(surfaceHeightDip(108, 1, 1.1)).toBe(121);
  expect(surfaceHeightDip(382, 1, 0.5)).toBe(193);
  expect(surfaceHeightDip(382, 1, 1.1)).toBe(423);
  expect(surfaceHeightDip(354, 0, 1.25)).toBe(443);
  expect(surfaceHeightDip(265, 1, 1)).toBe(267);
});

it('places fractions 0, 0.5 and 1 across the free space', () => {
  // Card 210 x 371: free space 1678 x 677, so half fractions give (855, 355) and full fractions (1694, 693).
  const area = client(0, 0, 1920, 1080);
  expect(overlayBounds('card', area, {x: 0, y: 0, scale: 1})).toEqual({x: 16, y: 16, width: 210, height: 371});
  expect(overlayBounds('card', area, {x: 0.5, y: 0.5, scale: 1})).toEqual({x: 855, y: 355, width: 210, height: 371});
  expect(overlayBounds('card', area, {x: 1, y: 1, scale: 1})).toEqual({x: 1694, y: 693, width: 210, height: 371});
  // Strip free height 1080 - 16 - 56 = 1008 gives y 1016. HUD free space in 960 x 540 is 704 x 158:
  // x = -960 + 16 + 176 = -768; y = round(16 + 0.75 x 158) = 135.
  expect(overlayBounds('strip', area, {x: 0, y: 1, scale: 1})).toEqual({x: 16, y: 1016, width: 1888, height: 56});
  expect(overlayBounds('hud', client(-960, 0, 960, 540), {x: 0.25, y: 0.75, scale: 1})).toEqual({x: -768, y: 135, width: 224, height: 350});
});

it('keeps every scaled placement inside its client area', () => {
  for (const area of [client(0, 0, 1920, 1080), client(-2560, -300, 2560, 1440), client(13.5, 7.25, 1640.75, 980.5), OWNER_CLIENT]) {
    for (const layout of LAYOUTS) {
      for (const scale of [0.5, 1, 1.37, 2, 3]) {
        for (const [x, y] of [[0, 0], [1, 1], [0.3333, 0.6667]]) {
          const bounds = overlayBounds(layout, area, {x, y, scale});
          if (!bounds) continue;
          expect(bounds.x).toBeGreaterThanOrEqual(Math.floor(area.x));
          expect(bounds.y).toBeGreaterThanOrEqual(Math.floor(area.y));
          expect(bounds.x + bounds.width).toBeLessThanOrEqual(Math.ceil(area.x + area.width));
          expect(bounds.y + bounds.height).toBeLessThanOrEqual(Math.ceil(area.y + area.height));
        }
      }
    }
  }
});

it.each([
  {name: 'past the left and top edges', bounds: {x: -500, y: -500}, expected: {x: 0, y: 0}},
  {name: 'past the right and bottom edges', bounds: {x: 5000, y: 5000}, expected: {x: 1, y: 1}},
  {name: 'inside', bounds: {x: 855, y: 355}, expected: {x: 0.5, y: 0.5007}},
  {name: 'at a fraction that needs rounding', bounds: {x: 575, y: 16}, expected: {x: 0.3331, y: 0}}
])('converts a card dropped $name into clamped fractions', ({bounds, expected}) => {
  // With a 371 DIP window, the free space is 1678 x 677 and (575 − 16) / 1678 rounds to 0.3331.
  expect(placementFromBounds('card', client(0, 0, 1920, 1080), {...bounds, width: 210, height: 371}, {x: 0.9, y: 0.9, scale: 1}))
    .toEqual({...expected, scale: 1});
});

it('converts a dropped strip against the height of its enabled sections', () => {
  // Every section: two rows, 56 DIP, free height 1008; 492 / 1008 = 0.488095. Driving-only: 1035, 492 / 1035 = 0.475362.
  const area = client(0, 0, 1920, 1080), previous = {x: 0.5, y: 0, scale: 1};
  expect(placementFromBounds('strip', area, {x: 16, y: 500, width: 1888, height: 56}, previous)).toEqual({x: 0.5, y: 0.4881, scale: 1});
  expect(placementFromBounds('strip', area, {x: 16, y: 500, width: 1888, height: 29}, previous, OVERLAY_PRESETS['driving-only']))
    .toEqual({x: 0.5, y: 0.4754, scale: 1});
});

it('converts a drop at the new scales against the size of that scale', () => {
  // Card at setting 3 is 630 x 1109. In 1920 x 1181 its free space is 1258 x 40, so (645, 36) gives halves.
  // HUD horizontal free space is 1776 at setting 0.5; (460 - 16) / 1776 = 0.25.
  const area = client(0, 0, 1920, 1080);
  expect(placementFromBounds('card', {...area, height: 1181}, {x: 645, y: 36, width: 630, height: 1109}, {x: 0, y: 0, scale: 3})).toEqual({x: 0.5, y: 0.5, scale: 3});
  expect(placementFromBounds('hud', area, {x: 460, y: 16, width: 112, height: 175}, {x: 0, y: 1, scale: 0.5})).toEqual({x: 0.25, y: 0, scale: 0.5});
});

it('keeps the previous fraction on an axis without free space, or when the layout does not fit', () => {
  // A 242 x 600 area has no horizontal free space; vertically (100 - 16) / (600 - 32 - 371) rounds to 0.4264.
  expect(placementFromBounds('card', client(0, 0, 242, 600), {x: 0, y: 100, width: 210, height: 371}, {x: 0.25, y: 0, scale: 1})).toEqual({x: 0.25, y: 0.4264, scale: 1});
  expect(placementFromBounds('card', client(0, 0, 200, 200), {x: 0, y: 0, width: 210, height: 371}, {x: 0.25, y: 0.75, scale: 1})).toEqual({x: 0.25, y: 0.75, scale: 1});
});

it('round-trips a placement through its bounds within one DIP', () => {
  for (const area of [client(0, 0, 1920, 1080), client(-639.3333, 10.6667, 1279.3333, 719.3333), client(-3840, -200, 3840, 2160)]) {
    for (const layout of LAYOUTS) {
      for (const scale of [0.5, 1, 1.75, 3]) {
        for (const [x, y] of [[0, 0], [0.1234, 0.9876], [1, 0.5]]) {
          const placed = overlayBounds(layout, area, {x, y, scale});
          if (!placed) continue;
          const back = placementFromBounds(layout, area, placed, {x: 0.5, y: 0.5, scale});
          const again = overlayBounds(layout, area, back)!;
          expect(Math.abs(again.x - placed.x)).toBeLessThanOrEqual(1);
          expect(Math.abs(again.y - placed.y)).toBeLessThanOrEqual(1);
          expect({width: again.width, height: again.height}).toEqual({width: placed.width, height: placed.height});
        }
      }
    }
  }
});

// The strip fills floor(1706.67 - 32) = 1674 DIP at every scale in the owner's client.
// At 50%, CSS width 4782 and inner width 4752 hold all 3976 CSS px in one row (16 DIP).
// At 100%, inner width 2364 needs two rows (56 DIP); larger zooms need three, four and six rows.
it.each([
  {scale: 0.5, size: {width: 1674, height: 16}},
  {scale: 1, size: {width: 1674, height: 56}},
  {scale: 1.5, size: {width: 1674, height: 122}},
  {scale: 2, size: {width: 1674, height: 216}},
  {scale: 3, size: {width: 1674, height: 483}}
])('uses the owner client width for the strip at the setting $scale', ({scale, size}) => {
  expect(overlaySize('strip', OWNER_CLIENT, scale)).toEqual(size);
});

// At x 0.8485, the remaining fractional width is 0.67 DIP, so x rounds to 1723.
// The bottom anchor is 1192 minus the reserved height; Driving only stays one row at 100%.
it.each([
  // One row at 50%: y = 1192 - 16 = 1176.
  {name: 'every section at 0.5', scale: 0.5, sections: LEGACY_SECTIONS, bounds: {x: 1723, y: 1176, width: 1674, height: 16}},
  // Two rows at 100%: y = 1192 - 56 = 1136.
  {name: 'every section at 1', scale: 1, sections: LEGACY_SECTIONS, bounds: {x: 1723, y: 1136, width: 1674, height: 56}},
  {name: 'driving only at 1', scale: 1, sections: OVERLAY_PRESETS['driving-only'], bounds: {x: 1723, y: 1163, width: 1674, height: 29}},
  // ET-071: y = 248 + (944 − 110) = 1082.
  {name: 'driving only at 2', scale: 2, sections: OVERLAY_PRESETS['driving-only'], bounds: {x: 1723, y: 1082, width: 1674, height: 110}}
])('places the owner strip at the bottom: $name', ({scale, sections, bounds}) => {
  expect(overlayBounds('strip', OWNER_CLIENT, {x: 0.8485, y: 1, scale}, sections)).toEqual(bounds);
});

it('keeps the strip width of the setting 1 in smaller clients', () => {
  // 1280 x 720: 1248 wide at 1 (ET-052: three rows, 82; two rows, 56 before) and at 0.5 (ET-071: CSS floor(3565.71) = 3565,
  // inner 3535 < 3674, two rows, 29; one row, 16, before). 1024 x 768: 992 wide, CSS floor(1417.14) = 1417, inner 1390,
  // four rows with the qualification reserve: ceil(106.4 + 2) = 109 (the earlier 70% was 896 × 82).
  expect(overlaySize('strip', client(0, 0, 1280, 720), 1)).toEqual({width: 1248, height: 82});
  expect(overlaySize('strip', client(0, 0, 1280, 720), 0.5)).toEqual({width: 1248, height: 29});
  expect(overlaySize('strip', client(0, 0, 1024, 768), 1)).toEqual({width: 992, height: 109});
});

it('keeps the same full client width across all supported scale settings', () => {
  for (const area of [client(0, 0, 1920, 1080), OWNER_CLIENT, client(0, 0, 1280, 720), client(0, 0, 1024, 768)]) {
    const atOne = overlaySize('strip', area, 1);
    expect(atOne).toBeDefined();
    for (let tenths = 5; tenths <= 30; tenths++) {
      const size = overlaySize('strip', area, tenths / 10);
      if (!size) continue;
      expect(size.width, `${tenths / 10}`).toBe(atOne!.width);
      expect(size.width, `${tenths / 10}`).toBeLessThanOrEqual(area.width - 32);
    }
  }
});

// ET-045c: placeSize positions any window size by the placement's fractions, so the controller can place the size Windows
// actually applied. Hand-computed in the owner's 2560 × 1440 physical client at 150%, 1706.67 × 960 DIP at (1706.67, 240):
// a 640 × 40 strip at x 0.8485, y 1 has free space 1674.67 − 640 = 1034.67 and 944 − 40 = 904, so
// x = round(1722.67 + 877.91) = 2601 and y = 248 + 904 = 1152. These sizes are explicit and do not depend on the scale.
it('positions any size by the placement fractions and refuses one that does not fit inside the margins', () => {
  const area = OWNER_CLIENT;
  expect(placeSize('strip', area, {x: 0.8485, y: 1, scale: 0.5}, {width: 640, height: 40})).toEqual({x: 2601, y: 1152, width: 640, height: 40});
  // The same placement for a 21 high window: y = 248 + 944 − 21 = 1171.
  expect(placeSize('strip', area, {x: 0.8485, y: 1, scale: 0.5}, {width: 640, height: 21})).toEqual({x: 2601, y: 1171, width: 640, height: 21});
  // A card keeps 16 on every side: 300 × 384 in 1920 × 1080 at x 1, y 0 is at 1920 − 16 − 300 = 1604, 16.
  expect(placeSize('card', client(0, 0, 1920, 1080), {x: 1, y: 0, scale: 1}, {width: 300, height: 384})).toEqual({x: 1604, y: 16, width: 300, height: 384});
  // Exactly the margins fit; one DIP more does not.
  expect(placeSize('strip', client(0, 0, 672, 100), {x: 0.5, y: 0.5, scale: 1}, {width: 640, height: 84})).toEqual({x: 16, y: 8, width: 640, height: 84});
  expect(placeSize('strip', client(0, 0, 672, 100), {x: 0.5, y: 0.5, scale: 1}, {width: 641, height: 84})).toBeUndefined();
  expect(placeSize('strip', client(0, 0, 672, 100), {x: 0.5, y: 0.5, scale: 1}, {width: 640, height: 85})).toBeUndefined();
  expect(placeSize('card', client(0, 0, 0, 100), {x: 0, y: 0, scale: 1}, {width: 10, height: 10})).toBeUndefined();
  expect(placeSize('card', client(0, 0, 100, 100), {x: 0, y: 0, scale: 1}, {width: 0, height: 10})).toBeUndefined();
});
it('equals overlayBounds for every layout at the layout size', () => {
  for (const area of [client(0, 0, 1920, 1080), client(-639.3333, 10.6667, 1279.3333, 719.3333), OWNER_CLIENT]) {
    for (const layout of LAYOUTS) {
      for (const sections of [DEFAULT_OVERLAY_SECTIONS, OVERLAY_PRESETS['job-focus'], OVERLAY_PRESETS['driving-only']]) {
        for (const scale of [0.5, 1, 2, 3]) {
          for (const [x, y] of [[0, 0], [0.8485, 1], [0.5, 0.25]]) {
            const placement = {x, y, scale}, size = overlaySize(layout, area, scale, sections);
            expect(size ? placeSize(layout, area, placement, size) : undefined).toEqual(overlayBounds(layout, area, placement, sections));
          }
        }
      }
    }
  }
});
// Windows may apply a narrower, taller window than requested. The explicit 1280 x 38 DIP fit leaves 394.67 DIP
// horizontal free space: (2058 - 1722.67) / 394.67 rounds to 0.8497. Its fitted bottom gives y = 1.
// Without the explicit size, the full-width layout clamps the same x to 1 and computes y against its 16 DIP row.
it('converts a drop against an explicit window size when one is given', () => {
  const area = OWNER_CLIENT, previous = {x: 0.8485, y: 1, scale: 0.5}, drop = {x: 2058, y: 1154, width: 1280, height: 38};
  expect(placementFromBounds('strip', area, drop, previous, OVERLAY_PRESETS['driving-only'])).toEqual({x: 1, y: 0.9763, scale: 0.5});
  expect(placementFromBounds('strip', area, drop, previous, OVERLAY_PRESETS['driving-only'], {width: 1280, height: 38})).toEqual({x: 0.8497, y: 1, scale: 0.5});
});
