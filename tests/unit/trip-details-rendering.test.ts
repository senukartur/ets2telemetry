import React from 'react';
import {readFileSync} from 'node:fs';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe, expect, it, vi} from 'vitest';
import type {AppLanguage, CargoClassification, JournalQualificationDetailRow, JournalTripDetail} from '../../packages/contracts/src';
import type {QualificationWire} from '../../packages/contracts/src/qualification';
import {TripCargo, TripCompleteness, TripConditions, TripFields, TripHeading, TripHistory, TripMoney, TripRoute, TripSite, TripTechnical, TripTimelineList} from '../../apps/desktop/src/trip-details';
import {HardModeTrip} from '../../apps/desktop/src/hard-mode/card';
import {journalCompletenessText, journalDetailText, type JournalTimelineItem} from '../../apps/desktop/src/journal-view';
import {journalTripPageValues} from '../../apps/desktop/src/screens/journal-tiles';
import {newHardModeDetails, evaluateHardMode, parseHardModeConfig} from '../../packages/telemetry-core/src/hard-mode';
import {DETAIL} from '../shared/journal-replies';
import {HARD_MODE_CONFIG} from '../shared/hard-mode';

// ET-077 (REG-009, REG-014), redesigned after the Dashboard's trip page: the static markup of the trip page, without the
// journal bridge. Expected texts are written by hand from en.ts and ru.ts. The site badge is the one shadcn-alias import.
vi.mock('@/components/ui/badge', () => ({
  Badge: ({variant, children, ...props}: {variant?: string; children?: React.ReactNode}) => React.createElement('span', {...props, 'data-variant': variant}, children)
}));

const money = (raw: string) => ({available: true as const, value: {raw, sdkType: 's64' as const, currency: {status: 'unknown' as const}}});
const OPEN = DETAIL as unknown as JournalTripDetail;
const DELIVERED: JournalTripDetail = {...OPEN, trip: {...OPEN.trip, outcome: 'delivered', closeReason: 'outcome', recordingCompleteness: 'complete', endedUtcMs: OPEN.trip.startedUtcMs + 3_000_000},
  outcomeDetails: {eventSeq: '9', record: {type: 'job.delivered', revenue: money('15000'), earnedXp: {available: true, value: 250}, cargoDamage: {available: true, value: 0, unit: 'fraction'},
    distance: {available: true, value: 150_000, unit: 'm'}, deliveryDuration: {available: true, value: '471', unit: 'min'}, autoParkUsed: {available: true, value: false}, autoLoadUsed: {available: true, value: true}}}};
const sentRow = {tripUuid: OPEN.trip.tripUuid, state: 'sent' as const, materialVersion: '1', latestRevision: 3, lastDurableUploadUtcMs: 1_000, reason: null};
const ZONE = 'UTC';
const page = (detail: JournalTripDetail, language: AppLanguage) => journalTripPageValues(detail, {language, timeZone: ZONE});
const render = (element: React.ReactElement) => renderToStaticMarkup(element);
const hardMode = (assessment = evaluateHardMode(parseHardModeConfig(HARD_MODE_CONFIG), 0, 'fixture')) => newHardModeDetails(assessment, null);
const fixtures = JSON.parse(readFileSync('tests/fixtures/qualification/companion-v1.json', 'utf8')) as {schema: string; value: unknown}[];
const RESULT = fixtures.filter(f => f.schema === 'ResultBatch').flatMap(f => (f.value as QualificationWire['ResultBatch']).items).find(item => item.assessmentBasis === 'current')!;
const decision = (current: typeof RESULT | null): JournalQualificationDetailRow => ({...sentRow, qualification: {current, previous: null, awaiting: current === null}});
const conditions = (detail: JournalTripDetail, language: AppLanguage, props: Partial<React.ComponentProps<typeof TripConditions>> = {}) =>
  render(React.createElement(TripConditions, {conditions: page(detail, language).conditions, language, site: null, serverConfigured: false, qualification: undefined, ...props}));

describe('trip page (ET-077, Dashboard layout)', () => {
  it.each([
    ['en', ['Distance', '150.0 km', 'Revenue', '15000', 'Cargo mass', 'Cargo damage']],
    ['ru', ['Пробег', '150.0 км', 'Выручка', '15000', 'Масса груза', 'Повреждения']]
  ] as const)('shows the route and four totals without explanations in %s', (language, texts) => {
    const html = render(React.createElement(TripRoute, {page: page(DELIVERED, language), language}));
    for (const text of texts) expect(html).toContain(text);
    expect(html.match(/data-testid="trip\.tile\./g)).toHaveLength(4);
    expect(html).toMatch(/data-testid="trip\.tile\.damage".*?<strong data-tone="ok">0/);
    // The planned, odometer and expected values and the recording notes stay under Technical details.
    expect(html).not.toMatch(/odometer|одометр|planned|по заказу|expected|ожидалось|samples|сэмпл/);
    expect(html).toContain('data-testid="trip.route.from"'); expect(html).toContain('data-testid="trip.route.to"');
  });
  it('shows what the odometer observed for a trip the game never delivered, and no damage or revenue it does not have', () => {
    const values = page(OPEN, 'en');
    expect(values.kpis.map(kpi => [kpi.id, kpi.label, kpi.value])).toEqual([['distance', 'Distance', '0.0 km'], ['money', 'Revenue', '—'], ['mass', 'Cargo mass', expect.any(String)], ['damage', 'Cargo damage', '—']]);
    expect(values.history.map(item => item.id)).toEqual(['start', 'end']);
    expect(values.history[1]).toMatchObject({tone: 'neutral', text: 'In progress', time: ''});
    expect(page({...OPEN, trip: {...OPEN.trip, outcome: 'cancelled', closeReason: 'outcome'}}, 'ru').kpis[1].label).toBe('Штраф за отмену');
  });
  it('marks a partial distance with one word (ET-112e)', () => {
    const accounting = {engine: 1 as const, distance: {status: 'partial' as const, breaks: ['truck-change' as const], quality: []}, fuel: {status: 'partial' as const, breaks: ['truck-change' as const], quality: []}};
    const html = render(React.createElement(TripRoute, {page: page({...OPEN, trip: {...OPEN.trip, accounting}}, 'ru'), language: 'ru'}));
    expect(html).toContain('<strong>0.0 км</strong><small>частично</small>');
    expect(page(OPEN, 'en').kpis[0].partial).toBeNull();
  });

  it.each([['en', 'Profile check pending', 'This recording may still join an earlier trip of the same job if the profile is confirmed in this game session; otherwise it stays separate.'],
    ['ru', 'Ожидает проверки профиля', 'Эта запись может ещё присоединиться к более раннему рейсу с тем же заказом, если профиль подтвердится в этом игровом сеансе; иначе она останется отдельной.']] as const)(
    'shows the pending profile check chip and its keyboard-reachable hint only when the trip carries it in %s', (language, chip, hint) => {
    const heading = (detail: JournalTripDetail) => render(React.createElement(TripHeading, {game: 'ets2', isHardMode: false, title: 'A → B', text: journalDetailText(detail, {language}), language}));
    expect(heading({...DELIVERED, trip: {...DELIVERED.trip, membership: 'pending'}})).toMatch(new RegExp(`data-testid="journal-detail-membership"[^>]*><svg.*?<span>${chip}</span>`));
    expect(heading({...DELIVERED, trip: {...DELIVERED.trip, membership: 'pending'}})).toMatch(new RegExp(`data-testid="journal-detail-membership-hint"[^>]*>${hint}<`));
    expect(heading(DELIVERED)).not.toContain('journal-detail-membership');
  });
  it.each([['en', 'Delivered', 'Complete'], ['ru', 'Доставлен', 'Полная']] as const)('titles the trip by its route and shows every chip with a word and an icon in %s', (language, outcome, completeness) => {
    const values = page(DELIVERED, language);
    const html = render(React.createElement(TripHeading, {game: 'ets2', isHardMode: true, title: values.title, text: journalDetailText(DELIVERED, {language}), language}));
    expect(values.title).toMatch(/ → /);
    expect(html).toContain(`<h1 data-testid="trip.header.title">${values.title.replaceAll('&', '&amp;')}</h1>`);
    expect(html).toMatch(new RegExp(`data-testid="journal-detail-outcome"[^>]*><svg.*?<span>${outcome}</span>`));
    expect(html).toMatch(new RegExp(`data-testid="journal-detail-completeness"[^>]*><svg.*?<span>${completeness}</span>`));
    expect(html).toContain('hard-mode-badge');
    expect(html).toMatch(/<p class="sr-only" data-testid="journal-detail-title">ETS2: /);
    expect(html).not.toContain('journal-delete');
  });
  it.each([
    ['en', 'Delivered late', 'Delivered late by 7 h 44 min of game time', 'Delivery delay', '7 h 44 min', 'Delivered'],
    ['ru', 'Доставлен с опозданием', 'Доставлен с опозданием на 7 ч 44 мин игрового времени', 'Опоздание', '7 ч 44 мин', 'Доставлен']
  ] as const)('says that and how late the cargo was delivered in %s', (language, badge, status, label, delay, onTime) => {
    const late: JournalTripDetail = {...DELIVERED, deliveredLateMinutes: '464'}, text = journalDetailText(late, {language});
    const heading = (detail: JournalTripDetail) => render(React.createElement(TripHeading, {game: 'ets2', isHardMode: false, title: 'A → B', text: journalDetailText(detail, {language}), language}));
    const route = (detail: JournalTripDetail) => render(React.createElement(TripRoute, {page: page(detail, language), language}));
    expect(heading(late)).toMatch(new RegExp(`data-variant="warn"[^>]*data-testid="journal-detail-outcome"[^>]*><svg.*?<span>${badge}</span>`));
    expect(route(late)).toContain(`<small data-testid="trip.route.status" data-tone="warn">${status}</small>`);
    expect(text.sections.find(section => section.id === 'trip')?.fields.find(field => field.id === 'outcome')?.value).toBe(badge);
    expect(text.sections.find(section => section.id === 'delivery')?.fields.find(field => field.id === 'lateBy')).toMatchObject({label, value: delay});
    expect(heading(DELIVERED)).toMatch(new RegExp(`data-variant="ok"[^>]*data-testid="journal-detail-outcome"[^>]*><svg.*?<span>${onTime}</span>`));
    expect(route(DELIVERED)).toContain(`<small data-testid="trip.route.status">${onTime}</small>`);
  });
  it('titles a trip without cities by its cargo', () => {
    const job = {...OPEN.job, values: {...OPEN.job.values, sourceCity: {available: false as const, reason: 'not-observed' as const}, destinationCity: {available: false as const, reason: 'not-observed' as const}}};
    expect(page({...OPEN, job}, 'en').title).toBe('Synthetic Cargo');
  });

  it.each([
    ['en', 'external_contracts', 'External contracts'],
    ['ru', 'external_contracts', 'Внешние контракты'],
    ['en', 'external_market', 'External market'],
    ['ru', 'external_market', 'Внешний рынок']
  ] as const)('shows a single-line World of Trucks heading for %s / %s', (language, value, marketLabel) => {
    const market = {available: true as const, value};
    const detail = {...OPEN, job: {...OPEN.job, values: {...OPEN.job.values, market}}};
    const values = page(detail, language);
    const html = render(React.createElement(TripHeading, {game: 'ats', isHardMode: false, title: values.title, text: journalDetailText(detail, {language}), language}));
    expect(html).toMatch(/data-testid="journal-detail-job-type"[^>]*><svg.*?<span>World of Trucks<\/span>/);
    expect(html).not.toContain(`class="yu-badge-note">${marketLabel}`);
    expect(html).toContain(`class="sr-only">${marketLabel}</span>`);
    const card = conditions(detail, language);
    expect(card).toMatch(/data-testid="trip.conditions.jobType"[^>]*><svg.*?<span>World of Trucks<\/span>/);
    expect(card).toContain(`class="sr-only">${marketLabel}</span>`);
  });

  it.each([['en', 'Heavy', 'Fragile', 'Valuable', 'Corrosive substances', 'unknown', 'none'],
    ['ru', 'Тяжёлый', 'Хрупкий', 'Ценный', 'Едкие вещества', 'неизвестно', 'нет']] as const)(
    'shows the full ADR class name inside the cargo card badge in %s', (language, heavy, fragile, valuable, adrName, unknown, none) => {
      const card = (classification?: CargoClassification) => render(React.createElement(TripCargo, {page: page(DELIVERED, language), language, ...(classification ? {classification} : {})}));
      const value: CargoClassification = {version: 1, fragility: 0.8, fragile: true, valuable: true, adr: {state: 'class', class: 8},
        overweight: false, oversize: null, groups: ['machinery', 'oversize']};
      const html = card(value);
      expect(html).toContain('data-testid="trip.cargo.name">Synthetic Cargo</dd>');
      expect(html).toContain('data-layout="full"');
      expect([...html.matchAll(/data-cargo-classification="([^"]+)"/g)].map(match => match[1])).toEqual(['adr', 'heavy', 'fragile', 'valuable']);
      for (const label of [heavy, fragile, valuable]) expect(html).toContain(`<span>${label}</span>`);
      expect(html).toMatch(new RegExp(`data-cargo-classification="adr"[^>]*><svg[^>]*lucide-flask-conical[ "][^>]*>.*?</svg><span>${adrName}</span>`));
      expect(html.match(new RegExp(`>${adrName}<`, 'g'))).toHaveLength(1);
      expect(card({...value, fragility: 0.2, fragile: false, valuable: false, adr: {state: 'none'}, groups: ['machinery']})).toContain(`data-testid="trip.cargo.properties">${none}</dd>`);
      expect(card()).toContain(`data-testid="trip.cargo.properties">${unknown}</dd>`);
      expect(html).toMatch(new RegExp(`<dt>${language === 'en' ? 'Truck' : 'Грузовик'}</dt>`));
      expect(html).not.toMatch(/Cargo mass<\/dt>|Масса груза<\/dt>/);
    });

  it.each([['en', 'Game mode', 'Job type', 'Hard Mode', 'Recording', 'Not evaluated'], ['ru', 'Режим игры', 'Тип заказа', 'Hard Mode', 'Запись', 'Не оценивался']] as const)(
    'lists the conditions and the site state only with a site row in %s', (language, ...labels) => {
      const [mode, job, hm, recording, none] = labels;
      const html = conditions(OPEN, language);
      for (const label of [mode, job, hm, recording]) expect(html).toContain(`<dt>${label}</dt>`);
      for (const id of ['gameMode', 'jobType', 'recording']) {
        expect(html).toMatch(new RegExp(`<span data-slot="badge"[^>]*data-testid="trip.conditions.${id}"`));
      }
      expect(html).toContain(`role="img" aria-label="${none}"`);
      expect(html).toContain('lucide-minus');
      expect(html).not.toContain('trip.site.state');
      expect(conditions(OPEN, language, {site: sentRow})).toContain('data-testid="trip.site.state"');
    });

  it('uses only an accessible check or cross for a recorded Hard Mode verdict', () => {
    const detail = {...DELIVERED, trip: {...DELIVERED.trip, isHardMode: true, hardModeDetails: hardMode()}};
    expect(conditions(detail, 'en')).toMatch(/data-testid="trip.conditions.hardMode">.*?data-variant="ok".*?aria-label="Qualifies".*?lucide-check.*?<\/svg><\/span><\/dd>/);
    expect(conditions({...detail, trip: {...detail.trip, isHardMode: false}}, 'en')).toMatch(
      /data-testid="trip.conditions.hardMode">.*?data-variant="error".*?aria-label="Does not qualify".*?lucide-x.*?<\/svg><\/span><\/dd>/);
  });

  it('shows Qualification only with a configured connection and keeps absent and awaiting assessments neutral', () => {
    const qualification = decision(RESULT).qualification;
    expect(conditions(DELIVERED, 'en', {qualification})).not.toContain('trip.conditions.qualification');
    const unavailable = conditions(DELIVERED, 'en', {serverConfigured: true});
    expect(unavailable).toMatch(/data-testid="trip.conditions.qualification">.*?data-variant="neutral".*?aria-label="Unavailable"/);
    expect(unavailable).not.toContain('trip.site.state');
    const awaiting = conditions(DELIVERED, 'ru', {serverConfigured: true, qualification: decision(null).qualification});
    expect(awaiting).toMatch(/data-testid="trip.conditions.qualification">.*?data-variant="neutral".*?aria-label="Ожидается оценка сервера"/);
  });

  it('uses the current server verdict and identifies passed, failed and unknown requirements in its hint', () => {
    if (RESULT.assessment?.availability !== 'retained' || !RESULT.assessment.limits) throw new Error('Retained fixture unavailable');
    const pass = conditions(DELIVERED, 'en', {serverConfigured: true, qualification: decision(RESULT).qualification});
    expect(pass).toMatch(/data-testid="trip.conditions.qualification">.*?aria-label="Pass".*?lucide-check/);
    expect(pass).toContain('Met 5 of 5 requirements');

    const failed = {...RESULT, assessment: {...RESULT.assessment, outcome: 'fail' as const, rules: RESULT.assessment.rules.map(rule =>
      rule.rule === 'cargo_mass' ? {...rule, result: 'fail' as const} : rule.rule === 'distance' ? {...rule, result: 'unknown' as const} : rule)}};
    const html = conditions(DELIVERED, 'ru', {serverConfigured: true, site: sentRow, qualification: {...decision(failed).qualification!, previous: RESULT}});
    expect(html).toMatch(/data-testid="trip.conditions.qualification">.*?aria-label="Не соответствует требованиям".*?lucide-x/);
    expect(html).toMatch(/class="yu-info-hint" aria-label="Подробнее: Qualification".*?lucide-info/);
    expect(html).toContain('Выполнено 3 из 5 условий');
    expect(html).toMatch(/data-state="fail" role="listitem">.*?Масса груза/);
    expect(html).toMatch(/data-state="unknown" role="listitem">.*?Фактическая дистанция/);
    expect(html).toMatch(/data-state="pass" role="listitem">.*?Типы прицепов/);
  });

  it.each([
    ['en', 'Observed 23,713.9 kg · Required ≤ 25,000 kg', 'Observed 1,682.4 km · Required Unrestricted'],
    ['ru', 'Наблюдаемое 23\u00a0713,9 кг · Требуется ≤ 25\u00a0000 кг', 'Наблюдаемое 1\u00a0682,4 км · Требуется Без ограничений']
  ] as const)('rounds mass and distance without adding a dollar sign to qualification requirements in %s', (language, mass, distance) => {
    const assessment = RESULT.assessment;
    if (assessment?.availability !== 'retained' || !assessment.limits) throw new Error('Retained fixture unavailable');
    const rules = assessment.rules.map(rule => rule.rule === 'cargo_mass' ? {...rule, observedKg: '23713.900390625'}
      : rule.rule === 'distance' ? {...rule, observedM: '1682371.09375'} : rule);
    const result = {...RESULT, assessment: {...assessment, limits: {...assessment.limits, massMinKg: null, massMaxKg: '25000', distanceMinM: null, distanceMaxM: null}, rules}};
    const html = conditions(DELIVERED, language, {serverConfigured: true, qualification: decision(result).qualification});
    expect(html).toContain(mass);
    expect(html).toContain(distance);
    expect(html).not.toContain('$');
  });

  it('rounds observed quantities across whole units and keeps the original threshold', () => {
    const assessment = RESULT.assessment;
    if (assessment?.availability !== 'retained' || !assessment.limits) throw new Error('Retained fixture unavailable');
    const rules = assessment.rules.map(rule => rule.rule === 'cargo_mass' ? {...rule, observedKg: '999.96'}
      : rule.rule === 'distance' ? {...rule, observedM: '12040'} : rule);
    const result = {...RESULT, assessment: {...assessment, limits: {...assessment.limits, massMinKg: null, massMaxKg: '999.95'}, rules}};
    const html = conditions(DELIVERED, 'en', {serverConfigured: true, qualification: decision(result).qualification});
    expect(html).toContain('Observed 1,000 kg · Required ≤ 999.95 kg');
    expect(html).toContain('Observed 12 km · Required');
  });

  it.each([['en', 'Site', 'Saved by the site', '"Sent" means the site saved the trip. The company decides on the site.'], ['ru', 'Сайт', 'Сохранено сайтом', 'Решение компании принимается на сайте.']] as const)('keeps the site card free of company acceptance in %s', (language, title, saved, note) => {
    const html = render(React.createElement(TripSite, {row: sentRow, language}));
    expect(html).toContain('data-testid="trip.site"'); expect(html).toContain(`<h2>${title}</h2>`); expect(html).toContain(saved);
    expect(html).toContain(note.replaceAll('"', '&quot;'));
    expect(html).not.toMatch(/accepted|approved|принят\b|одобрен/i);
  });
  it('keeps the site text free of acceptance wording for a state other than sent', () => {
    const html = render(React.createElement(TripSite, {row: {...sentRow, state: 'held', reason: 'validation', lastDurableUploadUtcMs: null}, language: 'en'}));
    expect(html).not.toContain('trip.site.saved');
    expect(html).toContain('A trip needs validation.');
  });

  it('keeps money per category with the fuel used and adds nothing a trip does not store', () => {
    const values = page(OPEN, 'en');
    const html = render(React.createElement(TripMoney, {page: values, language: 'en', charges: () => null}));
    for (const label of ['Expected income', 'Fines', 'Tolls', 'Ferries', 'Trains', 'Fuel used']) expect(html).toContain(`<dt>${label}</dt>`);
    expect(html.match(/journal-field-/g)).toBeNull();
    expect(html).not.toMatch(/Length|Refuel cost/);
    // The list of each charge is offered only while the trip has charges or their count is unknown, and reads nothing before
    // it opens. journal-view.test.ts pins how the count is derived.
    expect(render(React.createElement(TripMoney, {page: {...values, money: {...values.money, charges: 0}}, language: 'en', charges: () => 'read'}))).not.toContain('trip.charges');
    const charged = render(React.createElement(TripMoney, {page: {...values, money: {...values.money, charges: 2}}, language: 'ru', charges: open => open ? 'read' : null}));
    expect(charged).toMatch(/<details class="yu-trip-charges" data-testid="trip\.charges"><summary data-testid="trip\.charges\.toggle">.*?Каждое списание<\/summary><\/details>/);
    expect(render(React.createElement(TripMoney, {page: {...values, money: {...values.money, charges: null}}, language: 'en', charges: () => null}))).toContain('trip.charges.toggle');
    expect(render(React.createElement(TripMoney, {page: {...values, money: {...values.money, charges: 2}}, language: 'en'}))).not.toContain('trip.charges');
  });

  it('tells the history from the detail, and adds the site decision', () => {
    const items = page(DELIVERED, 'en').history;
    expect(items.map(item => [item.id, item.tone, item.text])).toEqual([['start', 'info', expect.stringMatching(/^(Job accepted|Recording started)$/)], ['end', 'ok', 'Cargo delivered']]);
    const html = render(React.createElement(TripHistory, {items, site: decision(RESULT), language: 'en', timeZone: ZONE}));
    expect(html.match(/<li /g)).toHaveLength(3);
    expect(html).toMatch(/data-testid="trip\.history\.site"><span>Site: /);
    expect(render(React.createElement(TripHistory, {items, site: decision(null), language: 'en'}))).not.toContain('trip.history.site');
    expect(page({...OPEN, trip: {...OPEN.trip, outcome: 'cancelled', closeReason: 'outcome', endedUtcMs: OPEN.trip.startedUtcMs}}, 'ru').history[1]).toMatchObject({tone: 'error', text: 'Заказ отменён'});
  });

  it('keeps Technical details closed and renders their tabs only while open', () => {
    const tabs = vi.fn((open: boolean) => open ? 'tabs' : null);
    const html = render(React.createElement(TripTechnical, {language: 'en', always: React.createElement('p', null, 'fields'), children: tabs}));
    expect(html).toMatch(/^<details class="yu-trip-technical" data-testid="trip\.technical"><summary data-testid="trip\.technical\.toggle">.*?Technical details.*?<\/summary>/);
    expect(html).toContain('<p>fields</p>'); expect(html).not.toContain('tabs');
    expect(tabs).toHaveBeenCalledWith(false);
  });

  it('includes the full current and previous assessments inside the collapsed Technical details when available', () => {
    const props = {language: 'en' as const, always: null, children: () => null};
    const qualification = decision(RESULT);
    const html = render(React.createElement(TripTechnical, {...props, qualification: {...qualification, qualification: {...qualification.qualification!, previous: RESULT}}}));
    expect(html).toMatch(/^<details class="yu-trip-technical" data-testid="trip\.technical"><summary.*?My qualification<\/small><\/summary>/);
    expect(html).toMatch(/data-testid="trip-qualification".*?data-testid="qualification-assessment".*?data-testid="qualification-previous"/);
    expect(render(React.createElement(TripTechnical, props))).not.toContain('My qualification');
  });

  it('names the latest Hard Mode evaluation by the outcome and counts the passing rules', () => {
    const details = hardMode();
    // A continued trip can keep the original rule count for its opening assessment.
    details.opening = {...details.opening, rules: details.opening.rules.slice(0, 12)};
    const delivered = render(React.createElement(HardModeTrip, {qualified: true, details, delivered: true, language: 'en'}));
    expect(delivered).toContain('At job start'); expect(delivered).toContain('At delivery'); expect(delivered).not.toContain('Latest check');
    expect(delivered).toContain('This trip qualifies'); expect(delivered).toContain('Settings snapshot kept with the trip');
    expect(delivered).toMatch(/data-testid="trip\.hardMode\.opening" data-state="pass"><span aria-hidden="true">✓ <\/span><span class="sr-only">pass: <\/span>12 of 12/);
    expect(delivered).toMatch(/data-testid="trip\.hardMode\.latest" data-state="pass"><span aria-hidden="true">✓ <\/span><span class="sr-only">pass: <\/span>13 of 13/);
    const open = render(React.createElement(HardModeTrip, {qualified: false, details, language: 'ru'}));
    expect(open).toContain('В начале заказа'); expect(open).toContain('Последняя проверка'); expect(open).not.toContain('При доставке');
    const none = render(React.createElement(HardModeTrip, {qualified: false, details: null, language: 'en'}));
    expect(none).toContain('Not evaluated.'); expect(none).not.toContain('At job start');
  });

  it('marks gaps and refuels apart from the event rows and keeps the five cells in order', () => {
    const items: JournalTimelineItem[] = [{kind: 'event', key: 'a', tone: 'info', eventSeq: '4', time: 't', type: 'Job configured', detail: 'd', attribution: 'this trip'},
      {kind: 'gap', key: 'b', tone: 'warn', eventSeq: '—', time: '—', type: 'Gap: lost events', detail: 'Lost events · 46 s', attribution: '—'},
      {kind: 'refuel', key: 'c', tone: 'ok', eventSeq: '—', time: 't2', type: 'Refuelled', detail: '286.0 L', attribution: '—'}];
    const html = render(React.createElement(TripTimelineList, {items}));
    expect(html.match(/data-testid="journal-event-row"/g)).toHaveLength(1);
    expect(html).toContain('data-testid="journal-timeline-gap"'); expect(html).toContain('data-testid="journal-timeline-refuel"');
    expect(html).toContain('data-event-seq="4"');
    expect([...html.matchAll(/data-cell="(\w+)"/g)].slice(0, 5).map(match => match[1])).toEqual(['seq', 'time', 'type', 'detail', 'attribution']);
  });

  it('shows the completeness totals and the no-guessing note', () => {
    const html = render(React.createElement(TripCompleteness, {text: journalCompletenessText(OPEN, 'ru'), language: 'ru'}));
    expect(html).toContain('role="img"'); expect(html).toContain('aria-label="Записано 1 с, пропуски без сэмплов нет"');
    expect(html).toContain('Пропуски без сэмплов'); expect(html).toMatch(/data-testid="trip\.completeness\.withoutSamples">нет</);
    expect(html).toMatch(/data-testid="trip\.completeness\.recordedNote">В записанное время могут входить сэмплы/);
    expect(html).toContain('Пропуск не заполняется догадками');
    expect(html).toMatch(/data-testid="trip\.completeness\.intervals">1</);
  });

  it('keeps every field in a closed section', () => {
    const html = render(React.createElement(TripFields, {sections: journalDetailText(DELIVERED, {language: 'en'}).sections, language: 'en'}));
    expect(html).toMatch(/^<details class="yu-trip-fields" data-testid="trip\.fields">/);
    expect(html).toContain('data-testid="journal-field-trip-tripId"'); expect(html).toContain('data-testid="journal-section-trip-note"');
  });
});
