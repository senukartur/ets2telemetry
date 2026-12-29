import {sameDashboardOwner, type DashboardOwner, type DashboardUploadStatus} from '../../../packages/contracts/src/dashboard-upload';
import type {
  AppLanguage, JournalAccounting, JournalCallResult, JournalDatabase, JournalExportResult, JournalEvent, JournalEventPage, JournalGame, JournalGameMode, JournalInterval, JournalIntervalPage, JournalMoneyTotals,
  JournalOutcome, JournalSample, JournalSamplePage, JournalSyncRow, JournalTripDetail, JournalTripListItem, JournalTripPage, JournalTripTotals, JournalWindow, RecordingHealth, TruckPowertrain, UnitProfiles
} from '../../../packages/contracts/src';
import {isTruckPowertrain} from '../../../packages/contracts/src/truck-powertrain';
import {JOURNAL_MARKET_KINDS, JOURNAL_TRIP_PAGE} from '../../../packages/contracts/src/journal';
import type {Currency, EventRecord, Money, UnavailableReason} from '../../../packages/contracts/src/protocol-v1';
import {resolveDisplayUnits, type DisplayUnits} from '../../../packages/telemetry-core/src/display-profile';
import {
  formatConsumption as coreFormatConsumption, formatDistance as coreFormatDistance, formatGear, formatMass as coreFormatMass, formatMoney as coreFormatMoney, formatMoneyAmount, formatPercent, formatPosition, formatRpm as coreFormatRpm,
  formatSpeed as coreFormatSpeed, formatTruckAmount
} from '../../../packages/telemetry-core/src/format';
import {truckPowertrain} from '../../../packages/telemetry-core/src/truck-powertrain';
import type {MoneyCurrency} from '../../../packages/telemetry-core/src/readings';
import * as BASE_COPY from './strings';
import {copyTable, localizedMeasurement} from './screens/app-copy';
import {DEFAULT_UNIT_PROFILES} from './unit-profiles';
import {formatLocalizedBoolean, formatLocalizedGameDuration, formatLocalizedGameTime, t, type I18nKey} from './i18n';

// Text of the trip journal (ET-016 PR-4, J12-J14): every string the Journal tab shows, built from one journal page or
// trip detail at a time. Pure, safe for renderer bundles and plain Node tests: type imports, telemetry-core formatting
// and the fixed texts of strings.ts only. Values arrive in canonical units and are converted here to the trip's own
// game profile (ETS2 metric, ATS US customary by default). An unavailable value is always `unavailable (reason)`, never
// zero; outcome and recording completeness are separate; distances and money kinds are never mixed, and money is never
// converted, netted or added across currencies. There is no trip average consumption (J21). See docs/journal.md.

export interface JournalTextOptions {
  /** The per-game display profiles; the ET-000 defaults until main sends the saved settings. */
  units?: UnitProfiles;
  /** The IANA time zone of the clock times; the system's local zone when absent. Tests pass a fixed zone. */
  timeZone?: string;
  /**
   * Whether the page is the first of its list (read without a cursor); true when absent. A read sets its next cursor
   * whenever a page is full, so a later page can be empty: it then says that nothing more follows, never that nothing
   * was recorded.
   */
  firstPage?: boolean;
  /** The user's active UI language. */
  language?: AppLanguage;
  energyPowertrain?: TruckPowertrain;
}
/** One labelled value. `note` says what the value means, such as "job offer, excludes ferries". */
export interface JournalField {id: string; label: string; value: string; note?: string}
export interface JournalSection {id: string; title: string; fields: JournalField[]; notes: string[]}
/** A badge's text and shadcn variant. */
export interface JournalBadge {text: string; variant: 'secondary' | 'destructive' | 'outline'}

export interface JournalModeBadge {kind: JournalGameMode['mode']; text: string; evidence: string; tone: 'ok' | 'warn' | 'neutral'}
/**
 * The kind of a trip's job market (ET-072): a market the SDK documents, World of Trucks for both external markets, `other`
 * for any other stored value and `unavailable` when the game did not provide one.
 */
export type JournalJobKind = 'cargo-market' | 'freight-market' | 'quick-job' | 'world-of-trucks' | 'other' | 'unavailable';
export interface JournalJobBadge {kind: JournalJobKind; text: string}
/** The Job type column of the list (ET-076): the market's label and, for World of Trucks, the market's name below it. */
export interface JournalJobLine {kind: JournalJobKind; text: string; sub: string | null}
export interface JournalTripRow {
  mode: JournalModeBadge;
  cargoClassification?: JournalTripListItem['cargoClassification'];
  /** The job type line; `specialTransport` is its label only when the game marked the job as special. */
  jobType: JournalJobLine; specialTransport: string | null;
  tripUuid: string; isHardMode: boolean; gameId: JournalGame; started: string; startedLabel: string; game: string; route: string; cargo: string;
  /** `Source company · destination company`. */
  companies: string;
  /** Display outcome and badge tone. A recording superseded by another job is presented as cancelled. */
  outcome: string; outcomeKind: JournalOutcome;
  /** Recording completeness, always shown as its own badge. */
  completeness: JournalBadge;
  plannedDistance: string;
  /** `of <planned distance>`, the line under the observed distance. */
  plannedOf: string;
  observedDistance: string; expectedIncome: string;
  /** `partial` under the observed distance when the engine-1 distance is partial; absent otherwise. */
  distancePartial?: string;
  /** `Profile check pending` for a closed recording that can still join an earlier trip; absent otherwise. */
  membership?: string;
}
export interface JournalListText {rows: JournalTripRow[]; empty: string | null; emptyNote: string | null; hasNext: boolean}
export interface JournalDetailText {
  mode: JournalModeBadge; jobType: JournalJobBadge; specialTransport: string | null; title: string; outcome: string; outcomeKind: JournalOutcome; completeness: JournalBadge; sections: JournalSection[];
  /** The pending profile check chip, as on the list row; absent otherwise. */
  membership?: string;
  /** How long after the deadline the cargo was delivered, in game time; absent when on time or unknown. */
  lateBy?: string;
}
export interface JournalIntervalRow {id: string; kind: string; cause: string; start: string; end: string; events: string}
export interface JournalIntervalText {total: string; rows: JournalIntervalRow[]; empty: string | null; hasNext: boolean}
export interface JournalEventRow {key: string; eventSeq: string; time: string; type: string; detail: string; attribution: string}
export interface JournalEventText {window: string; rows: JournalEventRow[]; empty: string | null; hasNext: boolean}
export type JournalSampleRow =
  | {kind: 'gap'; key: string; text: string}
  | {kind: 'restart'; key: string; text: string}
  | {kind: 'sample'; key: string; time: string; speed: string; fuel: string; consumption: string; range: string; rpm: string; gear: string; odometer: string;
    gameTime: string; position: string; cargoDamage: string};
/** A column heading of the sample table; `note` says what its values are, such as the SDK mean. */
export interface JournalColumn {label: string; note?: string}
export interface JournalSampleText {columns: JournalColumn[]; rows: JournalSampleRow[]; empty: string | null; hasNext: boolean}
/** One row of a trip's side card. */
export interface JournalSideRow {id: string; label: string; value: string}
/** The route line and the side cards of a trip (mockup T4); every value is the same text as the trip's full field list. */
interface JournalSideCard {rows: JournalSideRow[]; notes: string[]}
export interface JournalTripSideText {route: string; money: JournalSideCard; refuels?: JournalSideCard; vehicle: JournalSideCard}
export type JournalTimelineTone = 'info' | 'ok' | 'warn' | 'error' | 'neutral';
/** One timeline row: an event, a recording gap or a refuel. The cells keep the event table's order. */
export interface JournalTimelineItem {kind: 'event' | 'gap' | 'refuel'; key: string; tone: JournalTimelineTone; eventSeq: string; time: string; type: string; detail: string; attribution: string}
/**
 * Which interval labels belong to one timeline page: after the previous page's bound, through this page's. A page with
 * no bound of its own places nothing, and the last page has no upper bound, so every interval lands on exactly one page.
 */
export interface JournalTimelineBounds {after: number | null; through: number | null}
export interface JournalCompletenessText {
  recorded: string;
  /** The limit of the recorded value, which is a plain count of the trip's samples. */
  recordedNote: string;
  /** Every non-annotation gap, including those during which samples may still have been written. */
  gaps: string; intervals: string; note: string;
  /** Set when the trip has more intervals than the detail carries, so the gap total covers only the first ones. */
  partial: string | null;
  /** Totals for the recorded and gaps-without-samples bar, which is an aggregate and not a time axis. */
  bar: {recordedSeconds: number; gapSeconds: number; gapCount: number; gaps: string; label: string};
}

type JournalFailure = Extract<JournalCallResult<unknown>, {ok: false}>;
type Avail<T> = {available: true; value: T} | {available: false; reason: UnavailableReason};
/** The badge kinds of the SDK job markets, the map the list filter's SQL also uses. */
const JOB_KINDS: Readonly<Record<string, JournalJobKind>> = JOURNAL_MARKET_KINDS;

function createJournalText(language: AppLanguage) {

 const formatSpeed = (...args: Parameters<typeof coreFormatSpeed>) => localizedMeasurement(coreFormatSpeed(...args), language);

 const formatRpm = (...args: Parameters<typeof coreFormatRpm>) => localizedMeasurement(coreFormatRpm(...args), language);

 const formatMoney = (...args: Parameters<typeof coreFormatMoney>) => localizedMeasurement(coreFormatMoney(...args), language);

 const formatMass = (...args: Parameters<typeof coreFormatMass>) => localizedMeasurement(coreFormatMass(...args), language);

 const formatDistance = (...args: Parameters<typeof coreFormatDistance>) => localizedMeasurement(coreFormatDistance(...args), language);

 const formatConsumption = (...args: Parameters<typeof coreFormatConsumption>): ReturnType<typeof coreFormatConsumption> => {const result = coreFormatConsumption(...args); return 'text' in result ? {text: localizedMeasurement(result.text, language)} : result;};

  const {JOURNAL_ATTRIBUTION_TEXT, JOURNAL_CLOSE_REASON_TEXT, JOURNAL_COMPLETENESS_TEXT, JOURNAL_ERROR_TEXT, JOURNAL_EVENT_TYPE_TEXT, JOURNAL_EXPORT_ERROR_TEXT, JOURNAL_EXPORT_STRINGS, JOURNAL_GAME_MODE_EVIDENCE_TEXT, JOURNAL_GAME_MODE_TEXT, JOURNAL_GAME_TEXT, JOURNAL_INTERVAL_CAUSE_TEXT, JOURNAL_INTERVAL_KIND_TEXT, JOURNAL_JOB_SOURCE_TEXT, JOURNAL_LABEL_TEXT, JOURNAL_MONEY_CATEGORY_TEXT, JOURNAL_NOTE_TEXT, JOURNAL_OPENED_BY_TEXT, JOURNAL_OTHER_CAUSE, JOURNAL_OUTCOME_TEXT, JOURNAL_PURPOSE_TEXT, JOURNAL_REASON_TEXT, JOURNAL_SECTION_TEXT, JOURNAL_STRINGS, UNIT_GAME_TEXT} = copyTable(BASE_COPY, language);
const fill = (template: string, values: Record<string, string | number>) =>
  template.replace(/\{(\w+)\}/g, (match, key: string) => Object.hasOwn(values, key) ? String(values[key]) : match);
const unavailable = (reason: UnavailableReason) => `${JOURNAL_STRINGS.unavailable} (${JOURNAL_REASON_TEXT[reason]})`;
/** A value, or `unavailable (reason)`. Zero and false are values. */
function show<T>(input: Avail<T>, format: (value: T) => string): string {
  return input.available ? format(input.value) : unavailable(input.reason);
}
/** Game names; an empty name is a value and shows as `(empty)`. */
const name = (value: string) => value === '' ? JOURNAL_STRINGS.emptyText : value;
const nameOf = (input: Avail<string>) => show(input, name);

const formatters = new Map<string, Intl.DateTimeFormat>();
/** Compact journal date; the full local timestamp remains available on the table's time element. */
function listTime(utcMs: number, timeZone?: string): string {
  const date = new Date(utcMs);
  if (!Number.isFinite(date.getTime())) return unavailable('invalid');
  const key = `list:${timeZone ?? ''}`;
  let format = formatters.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(language === 'ru' ? 'ru-RU' : 'en-GB', {timeZone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
    formatters.set(key, format);
  }
  const parts = Object.fromEntries(format.formatToParts(date).map(part => [part.type, part.value]));
  return `${parts.day} ${parts.month.replace(/\.$/, '')}, ${parts.hour}:${parts.minute}`;
}
/** A UTC label as local clock time, `YYYY-MM-DD HH:MM:SS`. The label is never used for real durations. */
function localTime(utcMs: number, timeZone?: string): string {
  // A label outside the Date range (about ±8.64e15 ms) is an invalid reading, never a thrown RangeError.
  const date = new Date(utcMs);
  if (!Number.isFinite(date.getTime())) return unavailable('invalid');
  const key = timeZone ?? '';
  let format = formatters.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat('en-GB', {timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'});
    formatters.set(key, format);
  }
  const parts = Object.fromEntries(format.formatToParts(date).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

const unitsFor = (game: JournalGame, options: JournalTextOptions): DisplayUnits => resolveDisplayUnits(game, {profile: (options.units ?? DEFAULT_UNIT_PROFILES)[game]});
const currencyOf = (currency: Currency): MoneyCurrency => currency.status === 'sdk-documented' ? {basis: 'sdk-documented', code: currency.code, source: currency.source} : {basis: 'unknown'};
/** Exact raw digits with `CODE (SDK-documented)` or `(currency unknown)`; telemetry-core's formatMoney. */
const moneyText = (money: {raw: string; sdkType: Money['sdkType']; currency: Currency}) =>
  formatMoney({kind: 'revenue', raw: money.raw, sdkType: money.sdkType, currency: currencyOf(money.currency)});
/** Compact expected income: exact amount and currency, retaining the unknown-currency warning when needed. */
const expectedMoneyText = (money: Money) => localizedMeasurement(formatMoneyAmount({kind: 'revenue', raw: money.raw, sdkType: money.sdkType, currency: currencyOf(money.currency)}), language);
const distance = (units: DisplayUnits) => (meters: number) => formatDistance(meters, units.distance, 1);
const amount = (units: DisplayUnits, powertrain: TruckPowertrain) => (value: number) => powertrain === 'unknown'
  ? unavailable('not-observed') : localizedMeasurement(formatTruckAmount(value, powertrain === 'electric' ? 'kWh' : units.volume, 1), language);
/** Absolute game minutes (a decimal uint64) as `Day N, HH:MM`. */
const gameTime = (minutes: string, gameLanguage: AppLanguage = language) => formatLocalizedGameTime(BigInt(minutes), gameLanguage);

/** Fixed text for every journal refusal code (J11); a storage code adds its fixed cause, never error text. */
function journalErrorText(failure: JournalFailure): string {
  if (failure.code === 'DATABASE_UNAVAILABLE') return fill(JOURNAL_ERROR_TEXT.DATABASE_UNAVAILABLE, {cause: BASE_COPY.getRecordingCodeText(failure.storageCode, language)});
  return JOURNAL_ERROR_TEXT[failure.code];
}
/** The fixed result text of a trip export (ET-016 PR-5, J16): the row counts, a cancellation or the refusal code's sentence. */
function journalExportText(result: JournalExportResult): {text: string; failed: boolean} {
  if (result.ok) {
    const value = result.value;
    return value.outcome === 'cancelled' ? {text: JOURNAL_EXPORT_STRINGS.cancelled, failed: false}
      : {text: fill(JOURNAL_EXPORT_STRINGS.saved, {events: String(value.events), intervals: String(value.intervals), samples: String(value.samples)}), failed: false};
  }
  if (Object.hasOwn(JOURNAL_EXPORT_ERROR_TEXT, result.code)) return {text: JOURNAL_EXPORT_ERROR_TEXT[result.code as keyof typeof JOURNAL_EXPORT_ERROR_TEXT], failed: true};
  return {text: journalErrorText(result as JournalFailure), failed: true};
}
/** The persistent banner of a synthetic or replay test database (J3); null for history and before the first answer. */
function journalBannerText(database: JournalDatabase | undefined): string | null {
  return database ? JOURNAL_PURPOSE_TEXT[database.purpose] : null;
}

/** Display-only classification; the stored outcome and close reason remain available in the trip and its export. */
const outcomeKind = (trip: Pick<JournalTripListItem, 'outcome' | 'closeReason'>): JournalOutcome =>
  trip.outcome === 'none' && trip.closeReason === 'different-job' ? 'cancelled' : trip.outcome;
/** `Delivered`, `Cancelled`, `In progress`, or `No outcome — <close reason>`; never inferred from completeness. */
function outcomeText(trip: Pick<JournalTripListItem, 'outcome' | 'closeReason'>): string {
  const kind = outcomeKind(trip), text = JOURNAL_OUTCOME_TEXT[kind];
  return kind === 'none' && trip.closeReason !== null ? `${text} — ${JOURNAL_CLOSE_REASON_TEXT[trip.closeReason]}` : text;
}
function completenessBadge(completeness: JournalTripListItem['recordingCompleteness']): JournalBadge {
  return {text: JOURNAL_COMPLETENESS_TEXT[completeness], variant: completeness === 'complete' ? 'secondary' : completeness === 'partial' ? 'destructive' : 'outline'};
}
/** Module absence is presented as ordinary single-player; raw confidence remains unchanged. */
function ordinarySinglePlayer(mode: JournalGameMode): boolean {
  return mode.mode === 'single-player' && mode.method === 'module-scan' && mode.confidence === 'weak';
}
function gameModeText(mode: JournalGameMode, ambiguous: boolean): string {
  const evidence = mode.mode === 'unknown' || ordinarySinglePlayer(mode) ? '' : ` (${JOURNAL_GAME_MODE_EVIDENCE_TEXT.confidence[mode.confidence]}, ${JOURNAL_GAME_MODE_EVIDENCE_TEXT.method[mode.method]})`;
  return `${JOURNAL_GAME_MODE_TEXT[mode.mode]}${evidence}${ambiguous ? `; ${JOURNAL_STRINGS.gameModeChanged}` : ''}`;
}
function gameModeBadge(mode: JournalGameMode, ambiguous: boolean, label: string = JOURNAL_GAME_MODE_TEXT[mode.mode]): JournalModeBadge {
  const unconfirmed = mode.mode !== 'unknown' && mode.confidence !== 'strong' && !ordinarySinglePlayer(mode);
  const text = `${label}${unconfirmed ? ` · ${JOURNAL_STRINGS.gameModeUnconfirmed}` : ''}${ambiguous ? ` · ${JOURNAL_STRINGS.gameModeChanged}` : ''}`;
  return {kind: mode.mode, text, evidence: gameModeText(mode, ambiguous), tone: ambiguous || unconfirmed ? 'warn' : mode.mode === 'truckersmp' || mode.mode === 'haulmp' ? 'ok' : 'neutral'};
}
/** The mode line of a list row: an unknown mode reads `Mode unknown` under the game chip, never as single-player. */
const modeLine = (mode: JournalGameMode, ambiguous: boolean) => gameModeBadge(mode, ambiguous, mode.mode === 'unknown' ? t('j.modeUnknown', undefined, language) : JOURNAL_GAME_MODE_TEXT[mode.mode]);
const routeText = (job: JournalTripListItem['job']) => `${nameOf(job.sourceCity)} → ${nameOf(job.destinationCity)}`;
/**
 * The job market badge: a documented market's label, prefixed with World of Trucks for the external markets; any other
 * value (verbatim, `(empty)` for an empty one) or an unavailable market names the job market field. The raw value is never changed.
 */
function jobTypeBadge(market: Avail<string>): JournalJobBadge {
  if (!market.available) return {kind: 'unavailable', text: `${JOURNAL_LABEL_TEXT.market}: ${unavailable(market.reason)}`};
  if (!Object.hasOwn(JOB_KINDS, market.value)) return {kind: 'other', text: `${JOURNAL_LABEL_TEXT.market}: ${name(market.value)}`};
  const kind = JOB_KINDS[market.value], label = BASE_COPY.getJobMarketText(market.value, language);
  return {kind, text: kind === 'world-of-trucks' ? `${t('j.worldOfTrucks', undefined, language)} · ${label}` : label};
}
/**
 * The list's Job type column: a documented market's label, World of Trucks for the external markets with the market's
 * name below it, any other value verbatim (`(empty)` for an empty one) and `unavailable (reason)` when the game gave none.
 */
function jobLine(market: Avail<string>): JournalJobLine {
  if (!market.available) return {kind: 'unavailable', text: unavailable(market.reason), sub: null};
  if (!Object.hasOwn(JOB_KINDS, market.value)) return {kind: 'other', text: name(market.value), sub: null};
  const kind = JOB_KINDS[market.value], label = BASE_COPY.getJobMarketText(market.value, language);
  return kind === 'world-of-trucks' ? {kind, text: t('j.worldOfTrucks', undefined, language), sub: label} : {kind, text: label, sub: null};
}
type Provenance = JournalAccounting['distance'] | JournalAccounting['fuel'];
/** The names of a quantity's breaks or quality notes, joined. */
const quantityNames = (names: readonly string[]) => names.map(item => t(`j.qty.${item}` as I18nKey, undefined, language)).join(', ');
/** `partial: <reasons>` for a partial quantity; null otherwise. */
const partialText = (p: Provenance | undefined) => p?.status === 'partial' ? t('j.qty.partialReasons', {v: quantityNames(p.breaks)}, language) : null;
/**
 * A quantity field's note (ET-112e): `base`, then the reasons of a partial value (`partial: …`) or of an unavailable one,
 * then its quality notes except `hidden` ones that `base` already states. Without provenance it is `base` alone.
 */
function provenanceNote(base: string, p: Provenance | undefined, hidden: readonly string[] = []): string {
  if (!p) return base;
  const quality = (p.quality as readonly string[]).filter(item => !hidden.includes(item));
  return [base, ...(p.breaks.length ? [partialText(p) ?? quantityNames(p.breaks)] : []), ...(quality.length ? [quantityNames(quality)] : [])].join('; ');
}

/** `Special transport` only when the game marked the job as special; false and unavailable show nothing. */
const specialTransport = (special: Avail<boolean>) => special.available && special.value ? t('j.specialTransport', undefined, language) : null;

function tripRow(trip: JournalTripListItem, options: JournalTextOptions): JournalTripRow {
  const units = unitsFor(trip.game, options);
  const plannedDistance = show(trip.job.plannedDistance, distance(units));
  return {
    mode: modeLine(trip.gameMode, trip.gameModeAmbiguous), jobType: jobLine(trip.job.market), specialTransport: specialTransport(trip.job.isSpecialJob), tripUuid: trip.tripUuid, gameId: trip.game, started: localTime(trip.startedUtcMs, options.timeZone), game: JOURNAL_GAME_TEXT[trip.game], route: routeText(trip.job),
    startedLabel: listTime(trip.startedUtcMs, options.timeZone), companies: `${nameOf(trip.job.sourceCompany)} · ${nameOf(trip.job.destinationCompany)}`,
    isHardMode: trip.isHardMode, cargo: nameOf(trip.job.cargo), ...(trip.cargoClassification ? {cargoClassification: trip.cargoClassification} : {}),
    outcome: outcomeText(trip), outcomeKind: outcomeKind(trip), completeness: completenessBadge(trip.recordingCompleteness),
    plannedDistance, plannedOf: t('j.of', {v: plannedDistance}, language), observedDistance: trip.observedDistanceM.available ? distance(units)(trip.observedDistanceM.value) : '—',
    expectedIncome: trip.netIncome ? expectedMoneyText({...trip.netIncome, sdkType: 's64'}) : '—',
    ...(trip.accounting?.distance.status === 'partial' ? {distancePartial: t('j.qty.partial', undefined, language)} : {}),
    ...(trip.membership === 'pending' ? {membership: t('j.membershipPending', undefined, language)} : {})
  };
}

/**
 * One page of the trip list. An empty first page without filters is `No trips recorded`; with the recording state
 * `disabled` (no trip recorder, which production no longer has) it adds that game recording is off in this version. An empty later page
 * only says that no more trips follow.
 */
function journalListText(page: JournalTripPage, options: JournalTextOptions & {filtered: boolean; recording?: RecordingHealth['state']}): JournalListText {
  const first = options.firstPage ?? true;
  const empty = page.trips.length ? null : !first ? JOURNAL_STRINGS.noMoreTrips : options.filtered ? JOURNAL_STRINGS.emptyFiltered : JOURNAL_STRINGS.empty;
  return {rows: page.trips.map(trip => tripRow(trip, options)), empty,
    emptyNote: empty !== null && first && !options.filtered && options.recording === 'disabled' ? JOURNAL_STRINGS.recordingOffNote : null, hasNext: page.nextCursor !== null};
}

const field = (id: keyof typeof JOURNAL_LABEL_TEXT, value: string, note?: string): JournalField =>
  ({id, label: JOURNAL_LABEL_TEXT[id], value, ...(note ? {note} : {})});
const section = (id: keyof typeof JOURNAL_SECTION_TEXT, fields: JournalField[], notes: string[] = []): JournalSection =>
  ({id, title: JOURNAL_SECTION_TEXT[id], fields, notes});

function moneyLines(totals: JournalMoneyTotals): {fields: JournalField[]; notes: string[]} {
  const amounts = totals.incomplete ? totals.retainedSubtotal : totals;
  if (!amounts) return {fields: [], notes: [JOURNAL_STRINGS.moneyIncomplete]};
  const fields = (['fine', 'toll', 'ferry', 'train'] as const).flatMap(category => {
    const parts = [
      ...amounts.totals.filter(total => total.category === category).map(total =>
        `${moneyText(total)}, ${total.count === 1 ? JOURNAL_STRINGS.moneyCountOne : fill(JOURNAL_STRINGS.moneyCount, {count: total.count})}`),
      ...amounts.unavailable.filter(entry => entry.category === category).map(entry =>
        fill(JOURNAL_STRINGS.moneyUnavailable, {count: entry.count, reason: JOURNAL_REASON_TEXT[entry.reason]}))
    ];
    if (totals.incomplete && !parts.length) return [];
    return [{id: category, label: JOURNAL_MONEY_CATEGORY_TEXT[category], value: parts.length ? parts.join('; ') : JOURNAL_STRINGS.moneyNone}];
  });
  return {fields, notes: totals.incomplete ? [t('tr.moneySubtotal', undefined, language)] : []};
}

function refuelCard(refuels: NonNullable<JournalTripDetail['refuels']>, units: DisplayUnits): JournalSideCard {
  const rows: JournalSideRow[] = [];
  if (refuels.dieselL > 0) rows.push({id: 'fuelAdded', label: t('energy.fuelAdded', undefined, language), value: amount(units, 'diesel')(refuels.dieselL)});
  if (refuels.electricKWh > 0) rows.push({id: 'chargeAdded', label: t('energy.chargeAdded', undefined, language), value: amount(units, 'electric')(refuels.electricKWh)});
  if (rows.length === 0) rows.push({id: 'energyAdded', label: t('energy.confirmedAmount', undefined, language), value: t('energy.noConfirmedIncrease', undefined, language)});
  const note = refuels.unavailableReason === 'retained-path-unproven' ? 'energy.refuelRouteUnknown'
    : refuels.unavailableReason === 'annotation-limit' ? 'energy.refuelAnnotationLimit' : 'energy.refuelHistory';
  return {rows, notes: refuels.omitted ? [t(note, undefined, language)] : []};
}

/** The trip detail's summary sections (J13). */
function journalDetailText(detail: JournalTripDetail, options: JournalTextOptions = {}): JournalDetailText {
  const {trip, job: {values: job}} = detail, language = options.language ?? 'en';
  const units = unitsFor(trip.game, options), zone = options.timeZone;
  const truck = detail.truck?.values, truckType = truckPowertrain(trip.game, truck?.id.available ? truck.id.value : undefined);
  const powertrain = journalEnergyPowertrain(detail);
  const electric = powertrain === 'electric';
  const record = detail.outcomeDetails?.record ?? null;
  const delivered = record?.type === 'job.delivered' ? record : null, cancelled = record?.type === 'job.cancelled' ? record : null;
  const lateBy = detail.deliveredLateMinutes === undefined ? undefined : formatLocalizedGameDuration(BigInt(detail.deliveredLateMinutes), language);
  const outcome = lateBy === undefined ? outcomeText(trip) : t('out.late', undefined, language);
  const ended = trip.endedUtcMs === null ? JOURNAL_STRINGS.inProgress : localTime(trip.endedUtcMs, zone);
  const openedBy = trip.openedBy === 'event' ? fill(JOURNAL_OPENED_BY_TEXT.event, {eventSeq: trip.openedEventSeq ?? ''}) : JOURNAL_OPENED_BY_TEXT.checkpoint;
  const sections: JournalSection[] = [
    section('trip', [
      field('game', UNIT_GAME_TEXT[trip.game]), field('gameMode', gameModeText(trip.gameMode, trip.gameModeAmbiguous)), field('outcome', outcome),
      field('completeness', JOURNAL_COMPLETENESS_TEXT[trip.recordingCompleteness]), field('started', localTime(trip.startedUtcMs, zone)), field('ended', ended),
      field('openedBy', openedBy), field('session', trip.pluginSessionId), field('tripId', trip.tripUuid)
    ], [JOURNAL_STRINGS.timeNote]),
    section('distance', [
      field('plannedDistance', show(job.plannedDistance, distance(units)), JOURNAL_NOTE_TEXT.plannedDistance),
      field('observedDistance', show(trip.observedDistanceM, distance(units)), provenanceNote(JOURNAL_NOTE_TEXT.observedDistance, trip.accounting?.distance)),
      field('deliveredDistance', delivered ? show(delivered.distance, distance(units)) : JOURNAL_STRINGS.notDelivered, JOURNAL_NOTE_TEXT.deliveredDistance)
    ]),
    // The base note already says that refuels are excluded.
    {...section('fuel', [{...field('fuelUsed', show(trip.fuelUsedL, amount(units, powertrain)),
      provenanceNote(electric ? t('energy.useNote', undefined, language) : JOURNAL_NOTE_TEXT.fuelUsed, powertrain === 'unknown' ? undefined : trip.accounting?.fuel, ['refuel-excluded'])),
      ...(electric ? {label: t('energy.used', undefined, language)} : {})}]),
      ...(electric ? {title: t('energy.used', undefined, language)} : {})}
  ];
  const money = moneyLines(detail.money);
  const outcomeMoney = delivered ? field('revenue', show(delivered.revenue, moneyText), JOURNAL_NOTE_TEXT.revenue)
    : cancelled ? field('penalty', show(cancelled.penalty, moneyText), JOURNAL_NOTE_TEXT.penalty)
      : field('revenueOrPenalty', trip.outcome === 'open' ? JOURNAL_STRINGS.inProgress : JOURNAL_STRINGS.noOutcome);
  sections.push(section('money', [field('expectedIncome', show(job.expectedIncome, expectedMoneyText), JOURNAL_NOTE_TEXT.expectedIncome), outcomeMoney, ...money.fields],
    [...money.notes, JOURNAL_STRINGS.moneyNote]));
  const jobSource = detail.job.source === 'event' ? fill(JOURNAL_JOB_SOURCE_TEXT.event, {eventSeq: detail.job.eventSeq ?? ''})
    : fill(JOURNAL_JOB_SOURCE_TEXT.checkpoint, {eventSeq: detail.job.checkpointNextEventSeq ?? ''});
  sections.push(section('job', [
    field('sourceCity', nameOf(job.sourceCity)), field('sourceCompany', nameOf(job.sourceCompany)), field('destinationCity', nameOf(job.destinationCity)),
    field('destinationCompany', nameOf(job.destinationCompany)), field('cargo', nameOf(job.cargo)), field('cargoMass', show(job.cargoMass, kg => formatMass(kg, units.mass))),
    field('market', show(job.market, market => market === '' ? name(market) : BASE_COPY.getJobMarketText(market, language))), field('specialJob', show(job.isSpecialJob, v => formatLocalizedBoolean(v, language))), field('cargoLoaded', show(job.cargoLoaded, v => formatLocalizedBoolean(v, language))),
    field('deadline', show(job.deliveryDeadline, minutes => gameTime(minutes, language)), JOURNAL_NOTE_TEXT.deadline), field('jobSource', jobSource)
  ]));
  if (delivered) {
    sections.push(section('delivery', [
      field('earnedXp', show(delivered.earnedXp, String)), field('cargoDamage', show(delivered.cargoDamage, formatPercent)),
      field('deliveryDuration', show(delivered.deliveryDuration, minutes => formatLocalizedGameDuration(BigInt(minutes), language)), JOURNAL_NOTE_TEXT.deliveryDuration),
      ...(lateBy === undefined ? [] : [field('lateBy', lateBy, JOURNAL_NOTE_TEXT.lateBy)]),
      field('autoPark', show(delivered.autoParkUsed, v => formatLocalizedBoolean(v, language))), field('autoLoad', show(delivered.autoLoadUsed, v => formatLocalizedBoolean(v, language)))
    ]));
  }
  // A trip attached late has no truck or trailer identity until the game sends them again (J22).
  sections.push(truck ? section('truck', [
    field('brand', nameOf(truck.brand)), field('model', nameOf(truck.name)), field('licensePlate', nameOf(truck.licensePlate)),
    field('plateCountry', nameOf(truck.plateCountry)), {...field('fuelCapacity', show(truck.fuelCapacity, amount(units, truckType))),
      ...(truckType === 'electric' ? {label: t('energy.capacity', undefined, language)} : {})}
  ]) : section('truck', [], [JOURNAL_STRINGS.noTruck]));
  // Trailers in commit order; the label numbers the game's trailer slot (index 0 is trailer 1).
  const trailerFields = detail.trailers.items.flatMap(({values}, position) => {
    const number = values.index + 1, key = `trailer-${position}`;
    return [
      {id: `${key}-brand`, label: fill(JOURNAL_LABEL_TEXT.trailerBrand, {number}), value: nameOf(values.brand)},
      {id: `${key}-model`, label: fill(JOURNAL_LABEL_TEXT.trailerModel, {number}), value: nameOf(values.name)},
      {id: `${key}-body`, label: fill(JOURNAL_LABEL_TEXT.trailerBody, {number}), value: nameOf(values.bodyType)},
      {id: `${key}-plate`, label: fill(JOURNAL_LABEL_TEXT.trailerPlate, {number}), value: nameOf(values.licensePlate)}
    ];
  });
  const trailerNotes = detail.trailers.total === 0 ? [JOURNAL_STRINGS.noTrailers]
    : detail.trailers.total > detail.trailers.items.length ? [fill(JOURNAL_STRINGS.trailerTotal, {shown: detail.trailers.items.length, total: detail.trailers.total})] : [];
  sections.push(section('trailers', trailerFields, trailerNotes));
  const samples = detail.samples;
  sections.push(section('samples', [
    field('sampleCount', String(samples.count)),
    ...(samples.firstUtcMs !== null && samples.lastUtcMs !== null ? [field('firstSample', localTime(samples.firstUtcMs, zone)), field('lastSample', localTime(samples.lastUtcMs, zone))] : [])
  ]));
  return {mode: gameModeBadge(trip.gameMode, trip.gameModeAmbiguous), jobType: jobTypeBadge(job.market), specialTransport: specialTransport(job.isSpecialJob), title: `${JOURNAL_GAME_TEXT[trip.game]}: ${routeText(trip.job)}`, outcome, outcomeKind: outcomeKind(trip), completeness: completenessBadge(trip.recordingCompleteness), sections,
    ...(lateBy === undefined ? {} : {lateBy}),
    ...(trip.membership === 'pending' ? {membership: t('j.membershipPending', undefined, language)} : {})};
}

/** The available values joined by `separator`, or the first value's `unavailable (reason)` when none is available. */
const joined = (separator: string, ...values: Avail<string>[]) => {
  const present = values.filter(item => item.available);
  return present.length ? present.map(nameOf).join(separator) : nameOf(values[0]);
};
/** The route line and the side cards of a trip's page, built from the same detail as its field list. */
function journalTripSideText(detail: JournalTripDetail, options: JournalTextOptions = {}): JournalTripSideText {
  const {trip, job: {values: job}} = detail, units = unitsFor(trip.game, options);
  const started = t('tr.started', {v: localTime(trip.startedUtcMs, options.timeZone)}, language);
  const money = moneyLines(detail.money);
  // A trip keeps every configuration in commit order, so the latest of each trailer slot wins.
  const trailers = [...new Map(detail.trailers.items.map(({values}) => [values.index, values])).values()].sort((a, b) => a.index - b.index);
  const truck = detail.truck?.values;
  return {
    route: `${joined(', ', job.sourceCity, job.sourceCompany)} → ${joined(', ', job.destinationCity, job.destinationCompany)} · ${started}`,
    money: {rows: money.fields.map(({id, label, value}) => ({id, label, value})), notes: money.notes},
    ...(detail.refuels ? {refuels: refuelCard(detail.refuels, units)} : {}),
    vehicle: {
      rows: [
        ...(truck ? [{id: 'truck', label: t('tr.truckLabel', undefined, language), value: joined(' ', truck.brand, truck.name)}] : []),
        ...trailers.map(trailer => ({id: `trailer-${trailer.index}`, label: trailers.length > 1 ? t('tr.trailerN', {n: trailer.index + 1}, language) : t('tr.trailerLabel', undefined, language),
          value: joined(', ', trailer.bodyType, trailer.brand, trailer.name)})),
        {id: 'cargoMass', label: JOURNAL_LABEL_TEXT.cargoMass, value: show(job.cargoMass, kg => formatMass(kg, units.mass))}
      ],
      notes: [...(truck ? [] : [JOURNAL_STRINGS.noTruck]), ...(trailers.length ? [] : [JOURNAL_STRINGS.noTrailers])]
    }
  };
}

/** An interval cause from the recorder's fixed list; anything else is `other`, never stored text. */
function causeText(interval: JournalInterval): string {
  const cause = interval.cause === null ? JOURNAL_STRINGS.none : Object.hasOwn(JOURNAL_INTERVAL_CAUSE_TEXT, interval.cause) ? JOURNAL_INTERVAL_CAUSE_TEXT[interval.cause] : JOURNAL_OTHER_CAUSE;
  return interval.annotation ? `${cause} (${JOURNAL_STRINGS.annotation})` : cause;
}
/** One page of the trip's completeness intervals with the trip's total. */
function journalIntervalText(page: JournalIntervalPage, options: JournalTextOptions = {}): JournalIntervalText {
  const time = (utcMs: number | null) => utcMs === null ? '—' : localTime(utcMs, options.timeZone);
  return {
    total: fill(JOURNAL_STRINGS.intervalsTotal, {count: page.total}),
    rows: page.intervals.map(interval => ({id: interval.id, kind: JOURNAL_INTERVAL_KIND_TEXT[interval.kind], cause: causeText(interval),
      start: time(interval.startUtcMs), end: time(interval.endUtcMs),
      events: interval.firstEventSeq !== null && interval.lastEventSeq !== null ? fill(JOURNAL_STRINGS.eventRange, {first: interval.firstEventSeq, last: interval.lastEventSeq}) : '—'})),
    empty: page.intervals.length ? null : (options.firstPage ?? true) ? JOURNAL_STRINGS.noIntervals : JOURNAL_STRINGS.noMoreIntervals, hasNext: page.nextCursor !== null
  };
}

function windowText(window: JournalWindow): string {
  if((window.sourceCount ?? 0)>1)return '';
  if (!window.known) return JOURNAL_STRINGS.windowUnknown;
  const values = {from: window.fromEventSeq, through: window.throughEventSeq ?? ''};
  const template = {'open': JOURNAL_STRINGS.windowOpen, 'close-event': JOURNAL_STRINGS.windowCloseEvent, 'close-gap': JOURNAL_STRINGS.windowCloseGap,
    'end-of-session': JOURNAL_STRINGS.windowEndOfSession,'close-observation':''}[window.end];
  return fill(template, values);
}
const transferText = (record: Extract<EventRecord, {type: 'player.use.ferry' | 'player.use.train'}>) =>
  `${nameOf(record.sourceName)} → ${nameOf(record.targetName)}: ${show(record.amount, moneyText)}`;
function eventDetail(record: EventRecord, units: DisplayUnits): string {
  switch (record.type) {
    case 'job.configured': return `${nameOf(record.cargo)}, ${nameOf(record.sourceCity)} → ${nameOf(record.destinationCity)}`;
    case 'truck.configured': return `${nameOf(record.brand)} ${nameOf(record.name)}, ${nameOf(record.licensePlate)}`;
    case 'trailer.configured': return `${fill(JOURNAL_LABEL_TEXT.trailer, {number: record.index + 1})}: ${nameOf(record.bodyType)}, ${nameOf(record.licensePlate)}`;
    case 'trailer.cleared': return fill(JOURNAL_LABEL_TEXT.trailer, {number: record.index + 1});
    case 'gameTime.regression': return `${show(record.from.minutes, gameTime)} → ${show(record.to.minutes, gameTime)}`;
    case 'job.delivered': return `${JOURNAL_LABEL_TEXT.revenue} ${show(record.revenue, moneyText)}, ${JOURNAL_LABEL_TEXT.deliveredDistance.toLowerCase()} ${show(record.distance, distance(units))}`;
    case 'job.cancelled': return `${JOURNAL_LABEL_TEXT.penalty} ${show(record.penalty, moneyText)}`;
    case 'player.fined': return `${nameOf(record.offence)}: ${show(record.amount, moneyText)}`;
    case 'player.tollgate.paid': return show(record.amount, moneyText);
    case 'player.use.ferry': case 'player.use.train': return transferText(record);
    case 'source.gameMode': return gameModeText(record, false);
    default: return '';
  }
}
function attributionText(event: JournalEvent, tripUuid: string): string {
  const a = event.attribution;
  if (a === null) return JOURNAL_ATTRIBUTION_TEXT.none;
  if ((a.kind === 'trip' || a.kind === 'trip-before-loaded') && (a.logicalTripUuid ?? a.tripUuid) !== tripUuid) return JOURNAL_ATTRIBUTION_TEXT['other-trip'];
  return JOURNAL_ATTRIBUTION_TEXT[a.kind];
}
/** One page of the trip's timeline (J7) in the trip's own game profile. */
function journalEventText(page: JournalEventPage, trip: {tripUuid: string; game: JournalGame}, options: JournalTextOptions = {}): JournalEventText {
  const units = unitsFor(trip.game, options);
  return {
    window: windowText(page.window),
    rows: page.events.map(event => ({key: `${event.pluginSessionId ?? page.window.pluginSessionId}:${event.eventSeq}`,eventSeq: event.eventSeq, time: show(event.occurred.utcUnixMs, value => localTime(Number(value), options.timeZone)),
      type: JOURNAL_EVENT_TYPE_TEXT[event.type], detail: eventDetail(event.record, units), attribution: attributionText(event, trip.tripUuid)})),
    empty: page.events.length ? null : (options.firstPage ?? true) ? JOURNAL_STRINGS.noEvents : JOURNAL_STRINGS.noMoreEvents, hasNext: page.nextCursor !== null
  };
}

/** Game minutes of a sample: a whole, non-negative number; anything else reads as invalid. */
const sampleGameTime = (sample: JournalSample, language: AppLanguage = 'en') => sample.gameTime === null ? unavailable('not-observed')
  : show(sample.gameTime.minutes, minutes => Number.isSafeInteger(minutes) && minutes >= 0 ? formatLocalizedGameTime(BigInt(minutes), language) : unavailable('invalid'));
/** The SDK mean in the profile's unit. Zero L/100 km has no US mpg value and is shown as no consumption, never as zero mpg. */
function consumptionText(value: number, units: DisplayUnits, powertrain: TruckPowertrain): string {
  if (powertrain === 'unknown') return unavailable('not-observed');
  const result = formatConsumption(value, powertrain === 'electric' ? 'kWh/100 km' : units.consumption);
  return 'text' in result ? result.text : result.reason === 'zero-consumption' ? JOURNAL_STRINGS.zeroConsumption : unavailable('invalid');
}
/** The UTC label of an event as a number; only a label, never a duration. */
const eventLabel = (event: JournalEvent) => event.occurred.utcUnixMs.available ? Number(event.occurred.utcUnixMs.value) : null;
/** A source-monotonic length in whole seconds, null without both bounds. UTC labels are never used for a duration. */
function intervalSeconds(interval: JournalInterval): number | null {
  if (interval.startMonotonicNs === null || interval.endMonotonicNs === null) return null;
  const length = BigInt(interval.endMonotonicNs) - BigInt(interval.startMonotonicNs);
  return length < 0n ? null : length === 0n ? 0 : Math.max(1, Number((length + 500_000_000n) / 1_000_000_000n));
}
const EVENT_TONES: Readonly<Partial<Record<EventRecord['type'], JournalTimelineTone>>> = {'job.configured': 'info', 'job.delivered': 'ok', 'job.cancelled': 'error', 'player.fined': 'error'};
function intervalItem(interval: JournalInterval, options: JournalTextOptions, game: JournalGame): JournalTimelineItem {
  const shared = {key: `interval-${interval.id}`, time: interval.startUtcMs === null ? '—' : localTime(interval.startUtcMs, options.timeZone),
    eventSeq: interval.firstEventSeq !== null && interval.lastEventSeq !== null ? fill(JOURNAL_STRINGS.eventRange, {first: interval.firstEventSeq, last: interval.lastEventSeq}) : '—', attribution: '—'};
  if (interval.annotation) {
    const added = interval.detail?.addedLiters, type = interval.detail?.powertrain;
    const powertrain = isTruckPowertrain(type) ? type : options.energyPowertrain ?? 'unknown';
    return {...shared, kind: 'refuel', tone: 'ok', type: t(powertrain === 'electric' ? 'energy.increased' : powertrain === 'diesel' ? 'ev.refuel' : 'energy.unknownIncrease', undefined, language),
      detail: powertrain !== 'unknown' && typeof added === 'number' && Number.isFinite(added) ? amount(unitsFor(game, options), powertrain)(added) : '—'};
  }
  const seconds = intervalSeconds(interval), kind = JOURNAL_INTERVAL_KIND_TEXT[interval.kind];
  return {...shared, kind: 'gap', tone: 'warn', type: `${t('tr.ivGap', undefined, language)}: ${interval.cause === null ? kind : causeText(interval)}`,
    detail: `${kind} · ${seconds === null ? t('tr.gapUnknown', undefined, language) : journalDurationText(seconds, language)}`};
}
/**
 * One timeline page with the trip's gaps and refuels inserted by their UTC labels. Events keep their eventSeq order and
 * their text; a label only decides where a row is shown. An interval without a label comes last on the last page.
 */
function journalTimelineItems(page: JournalEventPage, text: JournalEventText, intervals: readonly JournalInterval[], bounds: JournalTimelineBounds, game: JournalGame, options: JournalTextOptions = {}): JournalTimelineItem[] {
  const last = page.nextCursor === null, shown = intervals.filter(interval => !interval.annotation || interval.cause === 'refuel');
  const placed = shown.filter((interval): interval is JournalInterval & {startUtcMs: number} => interval.startUtcMs !== null
    && (bounds.after === null || interval.startUtcMs > bounds.after) && (last || (bounds.through !== null && interval.startUtcMs <= bounds.through)))
    .sort((a, b) => a.startUtcMs - b.startUtcMs || Number(BigInt(a.id) - BigInt(b.id)));
  const items: JournalTimelineItem[] = [];
  let next = 0;
  text.rows.forEach((row, index) => {
    const event = page.events[index], label = eventLabel(event);
    while (label !== null && next < placed.length && placed[next].startUtcMs < label) items.push(intervalItem(placed[next++], options, game));
    items.push({...row, kind: 'event', tone: EVENT_TONES[event.type] ?? 'neutral'});
  });
  while (next < placed.length) items.push(intervalItem(placed[next++], options, game));
  return last ? [...items, ...shown.filter(interval => interval.startUtcMs === null).map(interval => intervalItem(interval, options, game))] : items;
}

/**
 * Whether the recording establishes that no sample was written during this interval: the consumer was disconnected or not
 * running, or no reading arrived (docs/trips.md, T13 and T17). Event loss, a discontinuity, a hole extended over readings and
 * a producer gap or attach cause reported as `not-connected` do not establish it; `storage-unavailable` is never written,
 * and `restore-loss` covers an eventSeq range only.
 */
const withoutSamples = (interval: JournalInterval) => interval.kind === 'not-connected' ? interval.cause === 'disconnected' || interval.cause === 'consumer-restart'
  : interval.kind === 'sample-loss' && interval.cause === 'reading-hole' && interval.detail?.includesReadings !== true;
/** The union of the given gap lengths: overlapping intervals of one session and clock are one gap, and only monotonic bounds count. */
function gapTotals(items: readonly JournalInterval[]): {count: number; seconds: number; unknown: number} {
  const gaps = items.filter(interval => !interval.annotation), spans = new Map<string, [bigint, bigint][]>();
  let unknown = 0;
  for (const gap of gaps) {
    if (intervalSeconds(gap) === null) {unknown++; continue;}
    // As in the chart, one plugin session and clock is one source; a missing session is a value of its own.
    const source = JSON.stringify([gap.pluginSessionId ?? null, gap.sourceClockId]);
    spans.set(source, [...(spans.get(source) ?? []), [BigInt(gap.startMonotonicNs ?? 0), BigInt(gap.endMonotonicNs ?? 0)]]);
  }
  let total = 0n;
  for (const list of spans.values()) {
    let reached: bigint | null = null;
    for (const [start, end] of list.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)) {
      if (reached === null || start >= reached) {total += end - start; reached = end;}
      else if (end > reached) {total += end - reached; reached = end;}
    }
  }
  return {count: gaps.length, seconds: total === 0n ? 0 : Math.max(1, Number((total + 500_000_000n) / 1_000_000_000n)), unknown};
}
/** The Completeness tab's aggregate: recorded time from the sample count and the gaps of the detail's intervals. */
function journalCompletenessText(detail: JournalTripDetail): JournalCompletenessText {
  const recordedSeconds = detail.samples.count, shown = detail.intervals.items.length;
  const totals = gapTotals(detail.intervals.items), missing = gapTotals(detail.intervals.items.filter(withoutSamples));
  const incomplete = detail.intervals.total > shown;
  const recorded = recordedSeconds > 0 ? journalDurationText(recordedSeconds, language) : '—';
  // Only the first intervals are read, so "none" could be false about the ones after them.
  const describe = (sum: ReturnType<typeof gapTotals>) => sum.count === 0 ? incomplete ? t('tr.ivNoneFirst', {shown}, language) : t('tr.ivNone', undefined, language)
    : [...(sum.unknown < sum.count ? [journalDurationText(sum.seconds, language)] : []), ...(sum.unknown > 0 ? [t('tr.ivUnknown', {n: sum.unknown}, language)] : [])].join(' · ');
  const gaps = describe(totals), withoutSampleGaps = describe(missing);
  return {recorded, recordedNote: t('tr.recordedLimit', undefined, language), gaps, intervals: String(detail.intervals.total), note: t('tr.ivNote', undefined, language),
    partial: incomplete ? t('tr.ivFirstOnly', {shown, total: detail.intervals.total}, language) : null,
    bar: {recordedSeconds, gapSeconds: missing.seconds, gapCount: missing.count, gaps: withoutSampleGaps, label: t('tr.ivBar', {recorded, gaps: withoutSampleGaps}, language)}};
}
/** `Saved by the site <time> · version <n>`, only for a durable upload; never says that the company accepted the trip. */
function journalSiteSaved(row: JournalSyncRow, options: JournalTextOptions = {}): string | null {
  if (row.state !== 'sent' || row.lastDurableUploadUtcMs === null) return null;
  const saved = t('tr.siteSaved', {time: localTime(row.lastDurableUploadUtcMs, options.timeZone)}, language);
  return row.latestRevision === null ? saved : `${saved} · ${t('tr.siteRevision', {n: row.latestRevision}, language)}`;
}

const sourceSecond = (sample: JournalSample) => BigInt(sample.monotonicNs) / 1_000_000_000n;
/**
 * One page of the trip's one-second samples (J14). Between consecutive rows of the same source clock whose source
 * seconds are more than 1 apart, a `no samples for N s` row names the N missing seconds; a change of source clock is a
 * `source restarted` row. Only the current page is held, so the first row of a page is compared with nothing.
 */
function journalSampleText(page: JournalSamplePage, game: JournalGame, options: JournalTextOptions = {}): JournalSampleText {
  const units = unitsFor(game, options), rows: JournalSampleRow[] = [], language = options.language ?? 'en';
  let previous: JournalSample | undefined;
  const powertrains = new Set<TruckPowertrain>();
  for (const sample of page.samples) {
    const powertrain = sample.powertrain ?? options.energyPowertrain ?? 'unknown';
    powertrains.add(powertrain);
    if (previous && (previous.pluginSessionId !== sample.pluginSessionId || previous.sourceClockId !== sample.sourceClockId)) rows.push({kind: 'restart', key: `restart-${sample.id}`, text: JOURNAL_STRINGS.sourceRestarted});
    else if (previous) {
      const missing = sourceSecond(sample) - sourceSecond(previous) - 1n;
      if (missing > 0n) rows.push({kind: 'gap', key: `gap-${sample.id}`, text: fill(JOURNAL_STRINGS.sampleGap, {seconds: missing.toString()})});
    }
    rows.push({kind: 'sample', key: sample.id, time: localTime(sample.utcMs, options.timeZone), speed: show(sample.speed, value => formatSpeed(value, units.speed)),
      fuel: show(sample.fuel, amount(units, powertrain)),
      consumption: show(sample.averageConsumption, value => consumptionText(value, units, powertrain)),
      range: show(sample.estimatedRange, distance(units)), rpm: show(sample.engineRpm, formatRpm), gear: show(sample.gear, formatGear),
      odometer: show(sample.odometer, distance(units)), gameTime: sampleGameTime(sample, language), position: show(sample.position, formatPosition),
      cargoDamage: sample.cargoDamage === undefined ? unavailable('not-observed') : journalDamageText(sample.cargoDamage, language)});
    previous = sample;
  }
  const L = JOURNAL_LABEL_TEXT;
  const amountLabel = powertrains.size === 1 && powertrains.has('electric') ? t('energy.charge', undefined, language)
    : powertrains.has('electric') ? t('energy.amount', undefined, language) : L.fuel;
  const columns: JournalColumn[] = [{label: L.time}, {label: L.speed}, {label: amountLabel}, {label: L.gear}, {label: L.rpm}, {label: L.odometer}, {label: L.range},
    {label: L.consumption, note: JOURNAL_NOTE_TEXT.consumption}, {label: L.gameTime}, {label: L.position, note: JOURNAL_NOTE_TEXT.position}, {label: L.cargoDamage}];
  return {columns, rows, empty: page.samples.length ? null : (options.firstPage ?? true) ? JOURNAL_STRINGS.noSamples : JOURNAL_STRINGS.noMoreSamples,
    hasNext: page.nextCursor !== null};
}

  return {partialText, localTime, journalErrorText, journalExportText, journalBannerText, outcomeText, completenessBadge, gameModeText, journalListText, journalDetailText, journalTripSideText, journalIntervalText, journalEventText, journalTimelineItems, journalCompletenessText, journalSiteSaved, journalSampleText};
}
const texts = {en: createJournalText('en'), ru: createJournalText('ru')};
const damageFormats = {
  en: new Intl.NumberFormat('en', {style: 'percent', maximumFractionDigits: 2}),
  ru: new Intl.NumberFormat('ru', {style: 'percent', maximumFractionDigits: 2})
};
export function journalDamageText(fraction: number, language: AppLanguage): string {
  const format = damageFormats[language], minFraction = 0.0001; // 0.01% as a fraction.
  return fraction > 0 && fraction < minFraction ? `<${format.format(minFraction)}` : format.format(fraction);
}
export const journalListText = (...args: Parameters<typeof texts.en.journalListText>): ReturnType<typeof texts.en.journalListText> => texts[args[1]?.language ?? 'en'].journalListText(...args);
export const journalDetailText = (...args: Parameters<typeof texts.en.journalDetailText>): ReturnType<typeof texts.en.journalDetailText> => texts[args[1]?.language ?? 'en'].journalDetailText(...args);
export const journalTripSideText = (...args: Parameters<typeof texts.en.journalTripSideText>): ReturnType<typeof texts.en.journalTripSideText> => texts[args[1]?.language ?? 'en'].journalTripSideText(...args);
export const journalTimelineItems = (...args: Parameters<typeof texts.en.journalTimelineItems>): ReturnType<typeof texts.en.journalTimelineItems> => texts[args[5]?.language ?? 'en'].journalTimelineItems(...args);
export const journalCompletenessText = (detail: JournalTripDetail, language: AppLanguage = 'en'): JournalCompletenessText => texts[language].journalCompletenessText(detail);
export const journalSiteSaved = (row: JournalSyncRow, options: JournalTextOptions = {}): string | null => texts[options.language ?? 'en'].journalSiteSaved(row, options);
export const journalIntervalText = (...args: Parameters<typeof texts.en.journalIntervalText>): ReturnType<typeof texts.en.journalIntervalText> => texts[args[1]?.language ?? 'en'].journalIntervalText(...args);
export const journalEventText = (...args: Parameters<typeof texts.en.journalEventText>): ReturnType<typeof texts.en.journalEventText> => texts[args[2]?.language ?? 'en'].journalEventText(...args);
export const journalSampleText = (...args: Parameters<typeof texts.en.journalSampleText>): ReturnType<typeof texts.en.journalSampleText> => texts[args[2]?.language ?? 'en'].journalSampleText(...args);
export const journalErrorText = (failure: JournalFailure, language: AppLanguage = 'en'): ReturnType<typeof texts.en.journalErrorText> => texts[language].journalErrorText(failure);
export const journalExportText = (result: JournalExportResult, language: AppLanguage = 'en'): ReturnType<typeof texts.en.journalExportText> => texts[language].journalExportText(result);
export const journalBannerText = (database: JournalDatabase | undefined, language: AppLanguage = 'en'): ReturnType<typeof texts.en.journalBannerText> => texts[language].journalBannerText(database);
export const outcomeText = (trip: Pick<JournalTripListItem, 'outcome' | 'closeReason'>, language: AppLanguage = 'en'): ReturnType<typeof texts.en.outcomeText> => texts[language].outcomeText(trip);
export const completenessBadge = (completeness: JournalTripListItem['recordingCompleteness'], language: AppLanguage = 'en'): ReturnType<typeof texts.en.completenessBadge> => texts[language].completenessBadge(completeness);
export const localTime = texts.en.localTime;
/** `partial: <reasons>` for a partial engine-1 quantity, null otherwise (the trip tiles, ET-112e). */
export function journalEnergyPowertrain(detail: JournalTripDetail): TruckPowertrain {
  const id = detail.truck?.values.id;
  return detail.energyPowertrain ?? truckPowertrain(detail.trip.game, id?.available ? id.value : undefined);
}
export const journalPartialText = (p: JournalAccounting['distance'] | JournalAccounting['fuel'] | undefined, language: AppLanguage = 'en'): string | null => texts[language].partialText(p);
export const gameModeText = (mode: JournalGameMode, ambiguous: boolean, language: AppLanguage = 'en'): string => texts[language].gameModeText(mode, ambiguous);

const LOCALES: Readonly<Record<AppLanguage, string>> = {en: 'en-US', ru: 'ru-RU'};
const PLURAL_FORMS: readonly string[] = ['one', 'few', 'many', 'other'];
/** The page subline of the list (ET-076), for instance `128 trips · 212 h recorded`. Hours below 10 keep one decimal; every hours value is rounded down, so recorded time is never overstated. */
export function journalTotalsText(totals: JournalTripTotals, language: AppLanguage = 'en'): string {
  const hours = totals.recordedSeconds / 3_600;
  const shown = hours < 10
    ? new Intl.NumberFormat(LOCALES[language], {minimumFractionDigits: 1, maximumFractionDigits: 1}).format(Math.floor(hours * 10) / 10)
    : new Intl.NumberFormat(LOCALES[language], {maximumFractionDigits: 0, useGrouping: false}).format(Math.floor(hours));
  const form = new Intl.PluralRules(LOCALES[language]).select(totals.trips);
  const key = `j.trips.${PLURAL_FORMS.includes(form) ? form : 'other'}` as 'j.trips.one' | 'j.trips.few' | 'j.trips.many' | 'j.trips.other';
  return `${t(key, {n: totals.trips}, language)} · ${t('j.hours', {h: shown}, language)}`;
}
/** `Showing 51–100`: the rows of the current page among the list. Null on an empty page. */
export function journalRangeText(pageNumber: number, rows: number, language: AppLanguage = 'en', total?: number): string | null {
  if (rows === 0) return total === undefined ? null : t('j.range', {from: 0, to: 0, n: total}, language);
  const from = (pageNumber - 1) * JOURNAL_TRIP_PAGE + 1;
  return total === undefined ? t('j.showing', {from, to: from + rows - 1}, language) : t('j.range', {from, to: from + rows - 1, n: total}, language);
}

/** Whether facts read for `owner` may still be shown: sync is configured, the owner is settled and it is the same owner. */
export function journalSyncOwnerCurrent(owner: DashboardOwner | undefined, status: DashboardUploadStatus | null | undefined): boolean {
  const connected = journalSyncConnectionOwner(status);
  return Boolean(connected && owner && sameDashboardOwner(connected, owner));
}
/** A paused sync still has a configured connection and owns its cached results. */
export function journalSyncConnectionOwner(status: DashboardUploadStatus | null | undefined): DashboardOwner | null {
  return status?.origin && (status.state === 'connected' || status.state === 'paused') ? status.owner : null;
}
/** A loaded page loses its decorations immediately when the displayed connection no longer owns it. */
export function journalPageSync(page: JournalTripPage | undefined, status: DashboardUploadStatus | null | undefined) {
  return journalSyncOwnerCurrent(page?.sync?.owner, status) ? page?.sync : undefined;
}
/** The list row's validated sync facts, kept with an opened trip because the trip detail has no sync field of its own. */
export interface JournalSiteFacts {owner: DashboardOwner; row: JournalSyncRow}
/** What opening a trip keeps from the list page: its row, only while the page's sync facts may be shown. */
export function journalSiteFacts(page: JournalTripPage | undefined, status: DashboardUploadStatus | null | undefined, tripUuid: string): JournalSiteFacts | null {
  const sync = journalPageSync(page, status), row = sync?.rows.find(item => item.tripUuid === tripUuid);
  return sync && row ? {owner: sync.owner, row} : null;
}
/** The row the Site block shows on this render; a disconnect or an owner change removes it at once. */
export function journalSiteRow(site: JournalSiteFacts | null, status: DashboardUploadStatus | null | undefined): JournalSyncRow | null {
  return site && journalSyncOwnerCurrent(site.owner, status) ? site.row : null;
}
/** The highest event label seen through this page, so the timeline's page bounds never go back when a label jumps. */
export function journalPageBound(page: JournalEventPage, after: number | null): number | null {
  return page.events.reduce<number | null>((bound, event) => {
    const label = event.occurred.utcUnixMs.available ? Number(event.occurred.utcUnixMs.value) : null;
    return label === null ? bound : bound === null ? label : Math.max(bound, label);
  }, after);
}
/** A count of seconds as `46 s`, `12 min 5 s` or `3 h 51 min`; hours and minutes round down, so time is never overstated. */
export function journalDurationText(seconds: number, language: AppLanguage = 'en'): string {
  const whole = Math.max(0, Math.floor(seconds));
  if (whole < 60) return t('tr.durS', {s: whole}, language);
  if (whole < 3_600) return t('tr.durMs', {m: Math.floor(whole / 60), s: whole % 60}, language);
  return t('tr.durHm', {h: Math.floor(whole / 3_600), m: Math.floor(whole % 3_600 / 60)}, language);
}
