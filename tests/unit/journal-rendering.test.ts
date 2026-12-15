import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe, expect, it, vi} from 'vitest';
import {ADR_CLASSES, type AdrClass} from '../../packages/contracts/src/cargo-classification';
import type {AppLanguage, CargoClassification, JournalTripListItem, JournalTripPage, JournalTripSync} from '../../packages/contracts/src';
import {TripTable} from '../../apps/desktop/src/journal-table';
import {JobTypeBadge, ModeBadge} from '../../apps/desktop/src/trip-badges';
import {journalListText} from '../../apps/desktop/src/journal-view';
import {LIST_ITEM, TRIP} from '../shared/journal-replies';

// ET-076 (REG-009, REG-014): the one-line trip table's static markup, without the journal bridge. The site badge is the
// one shadcn-alias import of the module graph. Expected texts are written by hand from en.ts and ru.ts. Which labels a
// narrow or wide card shows is CSS (shell.css, `@container journal`), so these cases check that every label is in the markup.
vi.mock('@/components/ui/badge', () => ({
  Badge: ({variant, children, ...props}: {variant?: string; children?: React.ReactNode}) => React.createElement('span', {...props, 'data-variant': variant}, children)
}));

const page = (trips: JournalTripListItem[]): JournalTripPage => ({database: {purpose: 'synthetic', schemaVersion: 6}, trips, nextCursor: null});
const ITEM = LIST_ITEM as unknown as JournalTripListItem;
const ADR_ICON_NAMES: Record<AdrClass, string> = {
  1: 'lucide-bomb',
  2: 'lucide-cylinder',
  3: 'lucide-flame',
  4: 'lucide-flame-kindling',
  6: 'lucide-skull',
  8: 'lucide-flask-conical',
};
const owner = {origin: 'https://dashboard.example', accountId: 'a', companyId: 'c', identityEpoch: 'e'};
const sentRow = {tripUuid: TRIP, state: 'sent' as const, materialVersion: '1', latestRevision: 1, lastDurableUploadUtcMs: 1_000, reason: null};
const sync: JournalTripSync = {owner, connectionVersion: '1', rows: [sentRow]};
function render(trips: JournalTripListItem[], language: AppLanguage, withSync: boolean | JournalTripSync = false): string {
  const {rows} = journalListText(page(trips), {filtered: false, language});
  return renderToStaticMarkup(React.createElement(TripTable, {rows, language, onOpen: () => undefined, ...(withSync ? {sync: withSync === true ? sync : withSync} : {})}));
}
/** One body cell's markup, by its position in the first row. */
const cell = (html: string, index: number) => [...html.slice(html.indexOf('<tbody')).matchAll(/<td[^>]*>(.*?)<\/td>/g)][index]?.[0] ?? '';
/** The header texts as assistive technology reads them: without the hint's hidden description and the narrow card's short name. */
const headers = (html: string) => [...html.matchAll(/<th[^>]*>(.*?)<\/th>/g)].map(match => match[1].replace(/<span id="[^"]*" class="sr-only"[^>]*>.*?<\/span>/, '').replace(/<span[^>]*aria-hidden="true"[^>]*>.*?<\/span>/g, '').replace(/<[^>]+>/g, ''));

describe('TripTable (ET-076)', () => {
  it.each([
    ['single-player', 'Single-player', 'neutral', 'user-round'], ['truckersmp', 'TruckersMP', 'ok', 'users-round'],
    ['haulmp', 'HaulMP', 'ok', 'users-round'], ['convoy', 'Convoy', 'neutral', 'users-round'], ['unknown', 'Mode unknown', 'neutral', 'circle-help'],
    ['truckersmp', 'TruckersMP · unconfirmed', 'warn', 'triangle-alert']
  ] as const)('uses a shared semantic badge for %s (%s)', (kind, text, tone, icon) => {
    const html = renderToStaticMarkup(React.createElement(ModeBadge, {mode: {kind, text, tone}}));
    expect(html).toContain(`data-variant="${tone}"`);
    expect(html).toContain(`lucide-${icon}`);
    expect(html).not.toContain('<button'); expect(html).not.toContain('title=');
    if (tone === 'warn') expect(html).toContain('<small class="yu-badge-note"> · unconfirmed</small>');
  });
  it.each([
    ['truckersmp', 'TruckersMP · unconfirmed', 'warn', 'users-round', true], ['single-player', 'Single-player · unconfirmed', 'warn', 'user-round', true],
    ['unknown', 'Mode unknown · ambiguous evidence', 'warn', 'circle-help', true], ['truckersmp', 'TruckersMP', 'ok', 'users-round', false], ['unknown', 'Mode unknown', 'neutral', 'circle-help', false]
  ] as const)('keeps the mode icon in the row form of %s (%s) and flags only weak evidence', (kind, text, tone, icon, flagged) => {
    const html = renderToStaticMarkup(React.createElement(ModeBadge, {mode: {kind, text, tone}, compact: true}));
    // Weak modes stay distinguishable from each other: each keeps its own icon, and none turns into the shared warning triangle.
    expect(html).toContain(`lucide-${icon}`); expect(html).not.toContain('lucide-triangle-alert');
    expect(html).toContain(`data-variant="${tone}"`);
    expect(html).toContain(`role="img" aria-label="${text}" title="${text}"`);
    expect(html.includes('yu-badge-flag')).toBe(flagged);
    expect(html).not.toContain('yu-badge-note');
  });
  it('keeps unsupported job values and missing reasons visible outside their compact badges', () => {
    for (const [kind, text, label] of [['other', 'A long game-provided market value', 'Other job type'], ['unavailable', 'unavailable (not observed)', 'Job type unknown']] as const) {
      const html = renderToStaticMarkup(React.createElement(JobTypeBadge, {job: {kind, text}, language: 'en'}));
      expect(html).toContain(`<span>${label}</span></span><small class="yu-badge-note">${text}</small>`);
      expect(html).toContain('lucide-circle-help');
    }
  });
  it.each([['en', 'Cancelled'], ['ru', 'Отменён']] as const)('presents a superseded job as a red cancellation badge (%s)', (language, label) => {
    const trip = {...ITEM, outcome: 'none' as const, closeReason: 'different-job' as const};
    const html = render([trip], language);
    expect(html).toMatch(new RegExp(`data-testid="journal-row-outcome"><span[^>]*data-variant="error"[^>]*>.*?${label}</span>`));
    expect(trip.outcome).toBe('none');
    expect(trip.closeReason).toBe('different-job');
  });
  it('marks only confirmed Hard Mode trips with a green badge and flame', () => {
    const html = render([{...ITEM, isHardMode: true}], 'ru');
    expect(html.match(/<span[^>]*data-testid="hard-mode-badge"[^>]*>/)?.[0]).toContain('data-variant="ok"');
    expect(html).toContain('lucide-flame');
    // The narrow card hides the letters, so the short badge also names itself on hover.
    expect(html).toContain('aria-label="Hard Mode" title="Hard Mode"');
    expect(render([ITEM], 'ru')).not.toContain('hard-mode-badge');
  });
  it('shows the compact date and preserves the full date in its title', () => {
    const rows = journalListText(page([ITEM]), {filtered: false, language: 'ru', timeZone: 'UTC'}).rows;
    const html = renderToStaticMarkup(React.createElement(TripTable, {rows, language: 'ru', onOpen: () => undefined}));
    expect(html).toContain('<time title="2026-10-11 00:00:00">11 окт, 00:00</time>');
  });
  it.each([
    ['en', ['Started', 'Game', 'Cargo', 'Job type', 'Route', 'Distance', 'Revenue', 'Outcome', 'Recording'], 'Site', 'Job'],
    ['ru', ['Начало', 'Игра', 'Груз', 'Тип заказа', 'Маршрут', 'Дистанция', 'Выручка', 'Итог', 'Запись'], 'Сайт', 'Заказ']
  ] as const)('lists its columns in order in %s and adds Site only with sync facts', (language, columns, site, shortJob) => {
    expect(headers(render([ITEM], language))).toEqual(columns);
    expect(headers(render([ITEM], language, true))).toEqual([...columns, site]);
    const html = render([ITEM], language);
    // The narrow card swaps the job header for a short name that assistive technology does not read twice.
    expect(html).toContain(`<span class="yu-journal-short" aria-hidden="true">${shortJob}</span>`);
    expect(html.match(/<col /g)).toHaveLength(9);
    expect(render([ITEM], language, true).match(/<col /g)).toHaveLength(10);
    expect(html).not.toContain('journal-sync-column');
    expect(render([ITEM], language, true)).toContain('journal-sync-column');
    // AC: the fuel column is gone, and the row carries no duplicate cell for it.
    expect(html).not.toContain('journal-row-fuel');
  });

  it('shows the mode icon and the job type badge on every row, with their texts in the markup', () => {
    const quick = {...ITEM, job: {...ITEM.job, market: {available: true as const, value: 'quick_job'}}};
    const external = {...ITEM, tripUuid: '7a000000-0000-4000-8000-000000000002', job: {...ITEM.job, market: {available: true as const, value: 'external_market'}}};
    const html = render([quick, external], 'en');
    expect(html.match(/data-testid="journal-row"/g)).toHaveLength(2);
    expect(html.match(/data-testid="journal-row-mode"/g)).toHaveLength(2);
    expect(html.match(/data-testid="journal-row-job-type"/g)).toHaveLength(2);
    expect(html).not.toContain('journal-mode-evidence-');
    // The fixture trip has an unknown mode: it shows as unknown, never as single-player.
    expect(html).toMatch(/<span[^>]*role="img" aria-label="Mode unknown" title="Mode unknown" data-testid="journal-row-mode" data-kind="unknown"[^>]*><svg[^>]*lucide-circle-help/);
    expect(html).not.toContain('yu-badge-note');
    expect(html).not.toContain('Single-player');
    expect(html).toMatch(/data-testid="journal-row-job-type"[^>]*data-kind="quick-job"[^>]*>.*?lucide-zap.*?<span>Quick job<\/span>/);
    expect(html).toMatch(/data-testid="journal-row-job-type"[^>]*data-kind="world-of-trucks"[^>]*>.*?lucide-globe.*?<span>World of Trucks<\/span>/);
    expect(html).toMatch(/data-testid="journal-row-job-type"[^>]*title="World of Trucks · External market"/);
    expect(html).toContain('<span class="sr-only" data-testid="journal-row-job-sub">External market</span>');
  });

  it('marks special transport with an icon beside the cargo only when the game flagged the job', () => {
    const special = {...ITEM, job: {...ITEM.job, isSpecialJob: {available: true as const, value: true}}};
    expect(cell(render([special], 'en'), 2)).toMatch(/role="img" aria-label="Special transport" title="Special transport" data-testid="journal-row-special"[^>]*><svg[^>]*lucide-construction/);
    expect(render([ITEM], 'en')).not.toContain('journal-row-special');
    expect(render([special], 'en')).not.toContain('data-cargo-classification="heavy"');
  });

  it.each([['en', 'Flammable liquids', 'Heavy', 'Fragile', 'Valuable'],
    ['ru', 'Легковоспламеняющиеся жидкости', 'Тяжёлый', 'Хрупкий', 'Ценный']] as const)(
    'places accessible compact cargo badges beside the cargo name in %s', (language, adr, heavy, fragile, valuable) => {
      const cargoClassification: CargoClassification = {version: 1, fragility: 0.8, fragile: true, valuable: true,
        adr: {state: 'class', class: 3}, overweight: true, oversize: null, groups: ['machinery']};
      const item = {...ITEM, cargoClassification, job: {...ITEM.job, cargo: {available: true as const, value: 'Steel'}}};
      const html = render([item], language);
      const cargo = html.match(/data-testid="journal-row-cargo">Steel<\/span><\/button>(.*?)<\/div>/)?.[1] ?? '';
      expect(cargo).toContain('data-layout="compact"');
      expect([...cargo.matchAll(/data-cargo-classification="([^"]+)"/g)].map(match => match[1])).toEqual(['adr', 'heavy', 'fragile', 'valuable']);
      expect(cargo).toMatch(new RegExp(`data-variant="warn"[^>]*role="img" aria-label="ADR: ${adr}" title="ADR: ${adr}"[^>]*><svg[^>]*>.*?</svg><span>ADR</span>`));
      for (const [label, icon] of [[heavy, 'weight'], [fragile, 'wine'], [valuable, 'gem']]) {
        expect(cargo).toMatch(new RegExp(`data-variant="neutral"[^>]*role="img" aria-label="${label}" title="${label}"[^>]*><svg[^>]*lucide-${icon}`));
        expect(cargo).not.toContain(`<span>${label}</span>`);
      }
      expect(render([ITEM], language)).not.toContain('cargo-badges');
      expect(render([ITEM], language)).not.toContain('cargo-unknown');
    });

  it.each(ADR_CLASSES)('uses the class %s icon in the compact ADR badge', adrClass => {
    const cargoClassification: CargoClassification = {version: 1, fragility: null, fragile: false, valuable: false,
      adr: {state: 'class', class: adrClass}, overweight: false, oversize: null, groups: []};
    const cargo = cell(render([{...ITEM, cargoClassification}], 'en'), 2);
    const iconClasses = cargo.match(/data-cargo-classification="adr"[^>]*><svg[^>]* class="([^"]+)"/)?.[1] ?? '';
    expect(iconClasses.split(' ')).toContain(ADR_ICON_NAMES[adrClass]);
  });

  it('opens the trip from its cargo name and shows only the odometer distance', () => {
    const cargo = {...ITEM, job: {...ITEM.job, cargo: {available: true as const, value: 'Steel'}, sourceCompany: {available: true as const, value: 'Vltava'}, destinationCompany: {available: true as const, value: 'Donau'}}};
    const html = render([cargo], 'ru');
    expect(html.match(/data-testid="journal-row-open"/g)).toHaveLength(1);
    expect(html).toMatch(/<button type="button" class="yu-journal-open" title="Steel" aria-label="Открыть рейс Steel" data-testid="journal-row-open"><span data-testid="journal-row-cargo">Steel<\/span><\/button>/);
    // A value too long for its column ends in an ellipsis, so both number cells carry their text as a title.
    expect(html).toContain('title="0.0 км" data-testid="journal-row-observed">0.0 км</td>');
    expect(html).toContain('title="—" data-testid="journal-row-expected">—</td>');
    expect(html).not.toContain('journal-row-planned');
    // The companies follow the route on the same line; the cell title keeps them when a narrow card hides them.
    expect(html).toMatch(/<td[^>]*title="[^"]* · Vltava · Donau"><div class="yu-journal-line yu-journal-route"><span data-testid="journal-row-route">[^<]*<\/span><small data-testid="journal-row-companies">Vltava · Donau<\/small><\/div><\/td>/);
  });

  it('keeps the profile check mark with its hint while omitting distance sublines (ET-112e)', () => {
    const accounting = {engine: 1 as const, distance: {status: 'partial' as const, breaks: ['reading-hole' as const], quality: []}, fuel: {status: 'complete' as const, breaks: [], quality: []}};
    const marked = render([{...ITEM, accounting, membership: 'pending'}], 'en');
    expect(marked).toContain('data-testid="journal-row-observed">0.0 km</td>');
    expect(marked).not.toContain('journal-row-planned');
    expect(marked).not.toContain('journal-row-distance-partial');
    expect(marked).toMatch(/data-testid="journal-row-membership">.*?<button[^>]*aria-label="More about: Profile check pending"[^>]*><svg[^>]*lucide-hourglass/);
    expect(marked).toContain('<strong>Profile check pending.</strong>');
    expect(marked).toContain('This recording may still join an earlier trip of the same job if the profile is confirmed in this game session; otherwise it stays separate.');
    expect(render([{...ITEM, accounting, membership: 'pending'}], 'ru')).toContain('<strong>Ожидает проверки профиля.</strong>');
    const plain = render([{...ITEM, accounting: {...accounting, distance: {status: 'complete' as const, breaks: [], quality: []}}}], 'en');
    expect(plain).not.toContain('journal-row-distance-partial'); expect(plain).not.toContain('journal-row-membership');
    expect(render([ITEM], 'en')).not.toContain('journal-row-distance-partial');
  });

  it('keeps the outcome, recording and site statuses as icon badges whose labels stay in the markup', () => {
    const html = render([{...ITEM, outcome: 'delivered' as const}], 'en', true);
    // The fixture trip is delivered, partially recorded and sent.
    for (const [index, label, icon] of [[7, 'Delivered', 'check'], [8, 'Partial', 'triangle-alert'], [9, 'Sent', 'check']] as const) {
      const status = cell(html, index);
      expect(status).toContain('yu-journal-status');
      expect(status).toMatch(new RegExp(`<svg[^>]*lucide-${icon}[^>]*>.*?</svg><span>${label}</span>`));
    }
    expect(cell(html, 7)).toMatch(/data-variant="ok"[^>]*title="Delivered"/);
    expect(cell(html, 8)).toMatch(/data-variant="warn"[^>]*data-testid="journal-row-completeness" title="Partial"/);
    expect(html.match(/<th[^>]*yu-journal-status/g)).toHaveLength(3);
  });

  it.each([
    {outcome: 'pass', state: 'pass', variant: 'ok', verdict: 'Pass'},
    {outcome: 'fail', state: 'fail', variant: 'error', verdict: 'Does not meet requirements'},
    {outcome: null, state: 'neutral', variant: 'neutral', verdict: 'Awaiting server assessment'}
  ] as const)('places the icon-only $state qualification badge after Hard Mode', ({outcome, state, variant, verdict}) => {
    const current = outcome === null ? null : {availability: 'retained' as const, outcome};
    const qualified: JournalTripSync = {...sync, rows: [{...sentRow, qualification: {current, awaiting: outcome === null}}]};
    const html = render([{...ITEM, isHardMode: true}], 'en', qualified), cargo = cell(html, 2);
    expect(cargo).toMatch(/data-testid="hard-mode-badge"[^>]*>.*?<span>HM<\/span><\/span><span[^>]*data-testid="journal-qualification"/);
    const medal = cargo.match(/<span[^>]*data-testid="journal-qualification"[^>]*><svg[^>]*lucide-medal[^>]*>.*?<\/svg><\/span>/)?.[0];
    const label = `My qualification: ${verdict}`;
    expect(medal).toContain(`data-variant="${variant}"`);
    expect(medal).toContain(`data-state="${state}" role="img" aria-label="${label}" title="${label}"`);
    expect(medal?.match(/<svg\b/g)).toHaveLength(1);
    expect(cell(html, 9)).toContain('data-testid="journal-row-sync"');
    expect(cell(html, 9)).not.toContain('qualification');
    // Without a retained result the row has no medal, and without Hard Mode the medal still follows the cargo marks.
    expect(render([{...ITEM, isHardMode: true}], 'en', true)).not.toContain('journal-qualification');
    expect(cell(render([ITEM], 'en', qualified), 2)).toContain('data-testid="journal-qualification"');
  });

  it('shows the site status as unavailable, never as an empty cell, when a trip has no sync row', () => {
    // The contract carries one sync row per trip, so this is a defect elsewhere; the cell must still not read as "nothing to send".
    const other = {...ITEM, tripUuid: '7a000000-0000-4000-8000-000000000009'};
    const html = render([other], 'en', true), site = cell(html, 9);
    expect(site).toMatch(/title="Unavailable\. Synchronization assessed when this page was read\. Refresh to update\." data-testid="journal-row-sync" data-variant="neutral"><svg[^>]*lucide-cloud-off[^>]*>.*?<\/svg><span>Unavailable<\/span>/);
    expect(html).not.toContain('journal-qualification');
    expect(html.slice(html.indexOf('<tbody')).match(/<td/g)).toHaveLength(10);
  });

  it('names what is unavailable in the route title instead of leaving a dangling separator', () => {
    // The fixture trip has a source city only; the title is the one place a narrow card shows the companies.
    expect(cell(render([ITEM], 'en'), 4)).toContain('title="Synthetic City A → unavailable (not observed) · unavailable (not observed) · unavailable (not observed)"');
  });
});
