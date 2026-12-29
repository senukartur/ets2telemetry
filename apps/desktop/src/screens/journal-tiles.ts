import type {JournalCallResult, JournalEvent, JournalEventPage, JournalGame, JournalTripDetail} from '../../../../packages/contracts/src';
import {journalDamageText, journalDetailText, journalDurationText, journalEnergyPowertrain, journalEventText, journalPartialText, journalTripSideText, localTime, type JournalDetailText, type JournalEventRow, type JournalSideRow, type JournalTextOptions} from '../journal-view';
import {t} from '../i18n';

export type TripKpiId = 'distance' | 'money' | 'mass' | 'damage';
export interface TripKpi {id: TripKpiId; label: string; value: string; tone: 'ok' | null; partial: string | null}
export interface TripPlace {city: string; company: string; time: string}
export type TripHistoryTone = 'info' | 'ok' | 'error' | 'neutral';
export interface TripHistoryItem {id: string; tone: TripHistoryTone; text: string; time: string}
export type TripConditionState = 'pass' | 'fail' | 'unknown';
type TripConditionValues = Pick<JournalDetailText, 'mode' | 'jobType' | 'completeness'> & {hardMode: TripConditionState};
export interface TripPageValues {
  /** The page heading: the cities of the job, or the cargo when neither city is known. */
  title: string;
  from: TripPlace; to: TripPlace;
  /** Above the route line: the total distance and the recorded time. */
  leg: string;
  /** Below the route line: the outcome without its explanation, or how late the cargo was delivered. */
  status: string; late: boolean;
  kpis: TripKpi[];
  cargo: {name: string; rows: JournalSideRow[]};
  conditions: TripConditionValues;
  /** `charges`: fines, tolls, ferries and trains attributed to the trip; null when there are too many to sum. */
  money: {rows: JournalSideRow[]; notes: string[]; charges: number | null};
  history: TripHistoryItem[];
}

/**
 * The values of the trip page (variant A of the redesign). Hero text and provenance are separate typed bindings; neither
 * digits nor currency are parsed out of formatted strings. Planned, odometer and per-sample values stay under Technical details.
 */
export function journalTripPageValues(detail: JournalTripDetail, options: JournalTextOptions = {}): TripPageValues {
  const text = journalDetailText(detail, options), side = journalTripSideText(detail, options), language = options.language ?? 'en';
  const field = (section: string, id: string) => text.sections.find(item => item.id === section)?.fields.find(value => value.id === id)?.value ?? '—';
  const {trip, job: {values: job}} = detail;
  const record = detail.outcomeDetails?.record;
  const delivered = record?.type === 'job.delivered' ? record : undefined, cancelled = record?.type === 'job.cancelled' ? record : undefined;
  const money = delivered ? delivered.revenue : cancelled?.penalty;
  // ET-112e: a delivered trip's total is the game's delivery distance; any other trip shows what the odometer observed.
  const gameDistance = delivered?.distance.available === true;
  const distance = gameDistance ? field('distance', 'deliveredDistance') : trip.observedDistanceM.available ? field('distance', 'observedDistance') : '—';
  // The partial mark belongs to the odometer distance, so the game's delivery distance never carries it.
  const partial = gameDistance || journalPartialText(trip.accounting?.distance, language) === null ? null : t('j.qty.partial', undefined, language);
  const seconds = detail.samples.count;
  const city = (value: typeof job.sourceCity) => value.available ? value.value : null;
  const source = city(job.sourceCity), destination = city(job.destinationCity), cargo = field('job', 'cargo');
  const vehicle = side.vehicle.rows.filter(row => row.id !== 'cargoMass');
  const notRecorded = t('tr.notRecorded', undefined, language);
  const powertrain = journalEnergyPowertrain(detail);
  const kpis: TripKpi[] = [
    {id: 'distance', label: t('tr.mileage', undefined, language), value: distance, tone: null, partial},
    {id: 'money', label: t(trip.outcome === 'cancelled' ? 'tr.penalty' : 'tr.revenue', undefined, language),
      value: money?.available ? `${money.value.raw}${money.value.currency.status === 'sdk-documented' ? ` ${money.value.currency.code}` : ''}` : '—', tone: null, partial: null},
    {id: 'mass', label: t('tr.cargoMass', undefined, language), value: job.cargoMass.available ? field('job', 'cargoMass') : '—', tone: null, partial: null},
    {id: 'damage', label: t('tr.damage', undefined, language), value: delivered?.cargoDamage.available ? journalDamageText(delivered.cargoDamage.value, language) : '—',
      tone: delivered?.cargoDamage.available && delivered.cargoDamage.value === 0 ? 'ok' : null, partial: null}
  ];
  const ended = trip.endedUtcMs === null ? null : localTime(trip.endedUtcMs, options.timeZone);
  const history: TripHistoryItem[] = [{id: 'start', tone: 'info', text: t(trip.openedBy === 'event' ? 'tr.hJob' : 'tr.hRecording', undefined, language), time: localTime(trip.startedUtcMs, options.timeZone)}];
  if (trip.outcome === 'delivered') history.push({id: 'end', tone: 'ok', text: t('tr.hDelivered', undefined, language), time: ended ?? '—'});
  else if (trip.outcome === 'cancelled') history.push({id: 'end', tone: 'error', text: t('tr.hCancelled', undefined, language), time: ended ?? '—'});
  else if (trip.outcome === 'open') history.push({id: 'end', tone: 'neutral', text: t('tr.hOpen', undefined, language), time: ''});
  else history.push({id: 'end', tone: 'neutral', text: t('tr.hEnded', undefined, language), time: ended ?? '—'});
  const fuelRow = {id: 'fuelUsed', label: t(powertrain === 'electric' ? 'energy.used' : 'tr.fuel', undefined, language), value: powertrain !== 'unknown' && trip.fuelUsedL.available ? field('fuel', 'fuelUsed') : '—'};
  return {
    title: source !== null || destination !== null ? `${source ?? '—'} → ${destination ?? '—'}` : cargo,
    from: {city: source ?? '—', company: field('job', 'sourceCompany'), time: localTime(trip.startedUtcMs, options.timeZone)},
    to: {city: destination ?? '—', company: field('job', 'destinationCompany'), time: ended ?? t('tr.hOpen', undefined, language)},
    leg: seconds > 0 ? `${distance} · ${journalDurationText(seconds, language)}` : distance,
    status: text.lateBy === undefined ? t(`out.${text.outcomeKind}`, undefined, language) : t('tr.lateBy', {v: text.lateBy}, language), late: text.lateBy !== undefined,
    kpis,
    cargo: {name: cargo, rows: vehicle.length ? vehicle : [{id: 'truck', label: t('tr.truckLabel', undefined, language), value: notRecorded}]},
    conditions: {mode: text.mode, jobType: text.jobType, completeness: text.completeness,
      hardMode: trip.isHardMode ? 'pass' : trip.hardModeDetails ? 'fail' : 'unknown'},
    money: {
      rows: [{id: 'expectedIncome', label: t('tr.expectedIncome', undefined, language), value: field('money', 'expectedIncome')}, ...side.money.rows, fuelRow, ...(side.refuels?.rows ?? [])],
      notes: side.money.notes,
      // Unknown (null) when the trip has too many charges to sum: each charge can still be listed from the events.
      charges: detail.money.incomplete ? null : [...detail.money.totals, ...detail.money.unavailable].reduce((sum, entry) => sum + entry.count, 0)
    },
    history
  };
}

/** Charge events of the money card's list, and the most events it reads before saying the list was cut. */
const CHARGE_TYPES: ReadonlySet<string> = new Set(['player.fined', 'player.tollgate.paid', 'player.use.ferry', 'player.use.train']);
export const TRIP_CHARGE_EVENT_LIMIT = 2_000;
/**
 * `missing`: charges the money totals count that the events did not list; 0 when the totals are unknown or the read was cut.
 * `discarded`: the totals are a subtotal or unknown, so the list may hold charges they leave out (progress discarded after a
 * save load).
 */
export interface TripChargeList {rows: JournalEventRow[]; read: number; cut: boolean; missing: number; discarded: boolean}
/**
 * Each fine, toll, ferry and train charge of the trip, read page by page from its events. Only events attributed to this
 * trip count, like the money totals; a charge of another recording of the trip is counted as missing. `expected` is
 * `money.charges` of the page values.
 */
export async function readTripCharges(list: (cursor?: string) => Promise<JournalCallResult<JournalEventPage>>, trip: {tripUuid: string; game: JournalGame},
  expected: number | null, options: JournalTextOptions = {}, onPage: (page: JournalEventPage) => void = () => undefined, limit = TRIP_CHARGE_EVENT_LIMIT
): Promise<JournalCallResult<TripChargeList>> {
  const rows: JournalEventRow[] = [];
  const own = (event: JournalEvent) => event.attribution !== null && (event.attribution.kind === 'trip' || event.attribution.kind === 'trip-before-loaded')
    && (event.attribution.logicalTripUuid ?? event.attribution.tripUuid) === trip.tripUuid;
  let cursor: string | undefined, read = 0;
  for (;;) {
    const result = await list(cursor);
    if (!result.ok) return result;
    const page = result.value;
    onPage(page);
    const text = journalEventText(page, trip, {...options, firstPage: cursor === undefined});
    page.events.forEach((event, index) => { if (CHARGE_TYPES.has(event.type) && own(event)) rows.push(text.rows[index]); });
    read += page.events.length;
    if (page.nextCursor === null || read >= limit) {
      const cut = page.nextCursor !== null;
      // A cut read cannot say which charges are missing; it says that it was cut instead.
      return {ok: true, value: {rows, read, cut, missing: expected === null || cut ? 0 : Math.max(0, expected - rows.length), discarded: expected === null}};
    }
    cursor = page.nextCursor;
  }
}
