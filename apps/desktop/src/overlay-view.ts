import type {AppLanguage, OverlayHardModeState, OverlayLayout, OverlayPresentation, OverlaySectionId, OverlayUrgency} from '../../../packages/contracts/src';
import {OVERLAY_HARD_MODE_RULES, sanitizeOverlayHardMode} from './overlay-hard-mode';
import {sanitizeOverlayQualification} from './overlay-qualification';
import {DEFAULT_OVERLAY_OPACITY, isOverlayOpacity} from './overlay-opacity';
import {CRUISE_CONTROL_OFF} from '../../../packages/telemetry-core/src/cruise-control';
import {SPEED_LIMIT_NONE} from '../../../packages/telemetry-core/src/speed-limit';
import {cardHeroHeightCss} from './overlay-rows';
import {STRIP_SECTION_IDS} from './overlay-strip';
import {localizedMeasurement} from './screens/app-copy';
import {CLUSTER_GAUGE_SECTIONS, formatCargoDamage, OVERLAY_GROUPS, type OverlayGroupId} from './overlay-sections';
import {getOverlaySectionShortText, getOverlaySectionText, getStrings, OVERLAY_QUALIFICATION_CAPTIONS} from './strings';
import {localizeDeadlineString, localizeGameTimeString, t, translateUnit} from './i18n';

// Pure renderer view model. Main/telemetry-core own numeric conversion and rounding; this view arranges their text
// and localizes known app-owned units, deadlines, clocks and provenance notes. It never reparses numbers or SDK names.
// formatter-localization.test.ts binds these localization paths to real formatter output; unit-profiles.test.ts guards
// against duplicated numeric conversion constants and rounding here.

/**
 * The speed limit road sign (ET-084). `shape` follows the game: a rectangle for ATS, otherwise a circle. `state` is
 * `limit` with a number; `no-limit` is the dashed form with a dash, both for no limit and for an unavailable reading, which
 * only `name`, the accessible name in words, tells apart. `digits` selects the smaller font at three digits.
 */
export interface OverlaySign {
  shape: 'circle' | 'rectangle';
  state: 'limit' | 'no-limit';
  number: string;
  digits: number;
  name: string;
}
export interface OverlayItem {
  id: OverlaySectionId;
  testId: `overlay-${OverlaySectionId}`;
  /** Full label for the card layout. */
  label: string;
  /** Short label for the strip, cluster panel and HUD. */
  short: string;
  /**
   * The formatted text, or a dash while unavailable. Speed, fuel, RPM and a set cruise control speed hold the number only;
   * `unit` holds the unit.
   */
  value: string;
  unit?: string;
  /**
   * Widest value text the strip reserves for this section (ET-045d), so a value change such as 99 to 100 never resizes the
   * section or moves its neighbours. Rendered invisibly; set only for speed, gear and RPM.
   */
  reserve?: string;
  detail?: string;
  detailTestId?: string;
  /** Engine RPM ring fraction in [0, 1]. */
  ring?: number;
  /** Speed arc fraction in [0, 1] on the speed gauge scale (ET-045f); set only on an available speed. */
  speedRing?: number;
  /**
   * The next mandatory break's urgency (ET-052): the renderer marks the item with it (a colour token, an underline when
   * due, `data-urgency`) and `urgencyName` is the state word appended to the item's accessible name (for assistive
   * technology; the visible cues are the colour and, when due, the underline). Set only on the `mandatory-break` item while it shows a value.
   */
  urgency?: OverlayUrgency;
  urgencyName?: string;
  /** Set only on the `speed-limit` item: `value` and `unit` feed the HUD line, this the road sign of the other layouts. */
  sign?: OverlaySign;
  unavailable: boolean;
}
/**
 * The fixed Hard Mode indicator (ET-070, owner decisions D1-D4), always the last element of every layout and never one of
 * the sections. `short` ("HM") is the strip and HUD label and `label` the card and cluster row label. `cue` is the
 * non-colour cue: a check when active, a cross when lost, none when not active (the strip keeps an empty slot of the same
 * width). `struck` strikes the strip and HUD label through on a loss. `rowValue` is the card and cluster value ("13/13",
 * "N/13", empty without a count, or the localized "lost"); `hudValue` is "N/13" only when not active with a count, since the
 * strip never shows a count (D2). `name` is the accessible name with the state in words.
 */
export type OverlayStatusCue = 'check' | 'cross' | 'none';
export interface OverlayHardModeItem {
  testId: 'overlay-hard-mode';
  state: OverlayHardModeState;
  label: string;
  short: string;
  cue: OverlayStatusCue;
  struck: boolean;
  rowValue: string;
  hudValue: string;
  name: string;
}
export type OverlayTagId = 'paused' | 'no-signal' | 'stale' | 'origin';
export interface OverlayTag {id: OverlayTagId; testId: `overlay-tag-${OverlayTagId}`; text: string}
export interface OverlayItemGroup {id: OverlayGroupId; items: OverlayItem[]}
export interface OverlayView {
  qualification?: {cue: import('../../../packages/contracts/src/qualification').QualificationCue; label: string; name: string};
  layout: OverlayLayout;
  source: OverlayPresentation['source'];
  origin: OverlayPresentation['origin'];
  status: OverlayPresentation['status'];
  freshness: OverlayPresentation['freshness'];
  paused: boolean;
  /** Not current: placeholders and icons are dimmed. Values are never kept, so nothing dimmed is a last-known value. */
  dim: boolean;
  tags: OverlayTag[];
  items: OverlayItem[];
  /** Groups with at least one item, in order; the strip draws a divider between neighbours. */
  groups: OverlayItemGroup[];
  /** Cluster gauge parts; set only when speed, gear or RPM is shown. */
  gauge?: {speed?: OverlayItem; gear?: OverlayItem; rpm?: OverlayItem};
  /** Items outside the cluster gauge, in order. */
  panel: OverlayItem[];
  /** The fixed Hard Mode indicator (ET-070); not one of `items`, `groups`, `panel` or the gauge. */
  hardMode: OverlayHardModeItem;
  /** The overlay edit mode (ET-012b): the renderer outlines the overlay and makes it a drag region. */
  editing: boolean;
  contentAnchorY: number;
  backgroundOpacity: number;
}

/** What the overlay shows before main's first delivery: no signal, no sections. */
export const OVERLAY_PLACEHOLDER: OverlayPresentation = Object.freeze({source: 'No game', origin: 'none', status: 'waiting', speed: '—', speedUnit: 'km/h',
  fuel: '—', fuelUnit: null, freshness: 'unavailable', layout: 'strip', paused: false, sections: Object.freeze([]), editing: false, language: 'en'});
const DASH = '—';
/**
 * The expected reserve width for remaining game time, "00 h 00 min" in the viewer's language, in the strip's CSS reserve like the other
 * stable widths (ET-045d), so a value change such as "9 min" to "1 h 05 min" never resizes the section. It is built with
 * the same localization as the value, so the Russian "ч" and "мин" are never under-reserved.
 */
const DURATION_RESERVE = '00 h 00 min';
const reserveFor = (id: OverlaySectionId, language: AppLanguage, text?: string): string | undefined => {
  if (id === 'game-time' && text?.includes('  MP ')) {
    // Use the wider sign and all ten digits of the s32 diagnostic. Older plugins keep the short clock.
    return `00:00  MP ${t('fmt.min', {m: '+0000000000'}, language)}`;
  }
  if (id === 'mandatory-break' || id === 'rest-state') return localizeDeadlineString(DURATION_RESERVE, language);
  if (id === 'cargo-damage') return formatCargoDamage(1, language);
  return VALUE_RESERVES[id];
};
/**
 * Stable value widths of the strip (ET-045d W1): a three-digit speed, the widest reserved gear form in the active font and a four-digit RPM. A wider value grows under the section's cap and ellipsis.
 * ET-050 (GD6): the gear reserve does not depend on the gear display mode. It lists the reverse form and both manual
 * range-splitter forms on separate lines ("R0", "0H", "0L"), and the strip's CSS reserves the widest line, so switching
 * modes or shifting between 1L and 1H never resizes the section. Window sizes and the row model are unchanged.
 * ET-050b (B8) adds the gearbox-aware crawler labels "LH" and "LL" as two more lines, so a crawler gear never widens the
 * section either; the 90 px cap, row heights and window sizes stay the same. The ETS2 crawler labels "C1" and "C2"
 * (B5 as amended on October 26, 2026) are two more lines.
 */
const VALUE_RESERVES: Partial<Record<OverlaySectionId, string>> = {speed: '000', gear: 'R0\n0H\n0L\nLH\nLL\nC1\nC2', rpm: '0000', 'cruise-control': '000'};
/** telemetry-core's formatRpm always ends in this suffix; only that exact form is split into number and unit. */
const RPM_SUFFIX = ' rpm';
/** Old projections retain their layout anchor; malformed provided values never become CSS/native coordinates. */
export function contentAnchorY(presentation: Pick<OverlayPresentation, 'layout' | 'contentAnchorY'>): number {
  const value = presentation.contentAnchorY;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : presentation.layout === 'cluster' ? 1 : 0;
}

/**
 * The Hard Mode indicator for a projection's `hardMode` in this language. The value is validated again, so a missing or
 * malformed one is not active without a count (D4); only an exactly valid `{state: 'active'}` is active.
 */
export function overlayHardModeItem(value: unknown, language: AppLanguage = 'en'): OverlayHardModeItem {
  const strings = getStrings(language), hardMode = sanitizeOverlayHardMode(value);
  const base = {testId: 'overlay-hard-mode' as const, state: hardMode.state, label: strings.overlayHardModeLabel, short: strings.overlayHardModeShort};
  if (hardMode.state === 'active') {
    const count = `${OVERLAY_HARD_MODE_RULES}/${OVERLAY_HARD_MODE_RULES}`;
    return {...base, cue: 'check', struck: false, rowValue: count, hudValue: '', name: strings.overlayHardModeActiveName.replaceAll('{total}', String(OVERLAY_HARD_MODE_RULES))};
  }
  if (hardMode.state === 'lost') return {...base, cue: 'cross', struck: true, rowValue: strings.overlayHardModeLost, hudValue: '', name: strings.overlayHardModeLostName};
  if (hardMode.passed === undefined) return {...base, cue: 'none', struck: false, rowValue: '', hudValue: '', name: strings.overlayHardModeInactiveName};
  const count = `${hardMode.passed}/${OVERLAY_HARD_MODE_RULES}`;
  return {...base, cue: 'none', struck: false, rowValue: count, hudValue: count, name: strings.overlayHardModeInactiveCountName.replace('{n}', String(hardMode.passed)).replace('{total}', String(OVERLAY_HARD_MODE_RULES))};
}

export function overlayView(presentation: OverlayPresentation = OVERLAY_PLACEHOLDER): OverlayView {
  const language = presentation.language ?? 'en';
  const strings = getStrings(language);
  const items = presentation.sections.map((section): OverlayItem => {
    const available = section.state === 'value';
    const reserve = reserveFor(section.id, language, available ? section.text : undefined);
    const base = {
      id: section.id,
      testId: `overlay-${section.id}` as const,
      label: getOverlaySectionText(section.id, language),
      short: getOverlaySectionShortText(section.id, language),
      unavailable: !available,
      ...(reserve ? {reserve} : {})
    };
    // Speed and fuel keep the separate number and unit of the ET-008 smoke contract; the unit stays visible beside a dash.
    if (section.id === 'speed') return {...base, value: available ? presentation.speed : DASH, unit: translateUnit(presentation.speedUnit, language),
      ...(available && section.speedRing !== undefined ? {speedRing: section.speedRing} : {})};
    if (section.id === 'fuel') {
      const unit = presentation.fuelUnit;
      const charge = t('energy.charge', undefined, language);
      return {...base, ...(unit === 'kWh' ? {label: charge, short: charge} : {}), value: available ? presentation.fuel : DASH,
        ...(unit === null ? {} : {unit: translateUnit(language === 'ru' && unit === 'US gal' ? 'gal' : unit, language)}),
      ...(available && section.detail ? {detail: section.detail, detailTestId: 'overlay-fuel-level'} : {})};
    }
    // ET-045d (W2): the RPM number and its unit are separate like speed and fuel, so the strip can reserve the number's
    // width and the cluster can size the unit apart. Only the fixed suffix is split; no number is parsed.
    if (section.id === 'rpm') {
      if (!available) return {...base, value: DASH, unit: translateUnit('rpm', language)};
      const ring = section.ring !== undefined ? {ring: section.ring} : {};
      return section.text.endsWith(RPM_SUFFIX) ? {...base, value: section.text.slice(0, -RPM_SUFFIX.length), unit: translateUnit('rpm', language), ...ring}
        : {...base, value: section.text, ...ring};
    }
    // ET-071: a set speed splits into number and unit like speed; `off` is the localized word and a dash has no unit, and
    // a dash has no unit.
    if (section.id === 'cruise-control') {
      if (!available) return {...base, value: DASH};
      if (section.text === CRUISE_CONTROL_OFF) return {...base, value: strings.overlayCruiseOff};
      const suffix = ` ${presentation.speedUnit}`;
      return section.text.endsWith(suffix) ? {...base, value: section.text.slice(0, -suffix.length), unit: translateUnit(presentation.speedUnit, language)}
        : {...base, value: section.text};
    }
    // ET-084: a limit splits into number and unit like a set speed. No limit and no reading are a dash without a unit, and
    // the same fixed sign, so a change between the three states never moves anything; only the accessible name differs.
    if (section.id === 'speed-limit') {
      const shape = presentation.source === 'ATS' ? 'rectangle' as const : 'circle' as const;
      const dashed = (name: string): OverlayItem => ({...base, value: DASH, sign: {shape, state: 'no-limit', number: DASH, digits: DASH.length, name}});
      if (!available) return dashed(strings.overlaySpeedLimitUnavailableName);
      if (section.text === SPEED_LIMIT_NONE) return dashed(strings.overlaySpeedLimitNoneName);
      const suffix = ` ${presentation.speedUnit}`, unit = section.text.endsWith(suffix) ? translateUnit(presentation.speedUnit, language) : undefined;
      const number = unit === undefined ? section.text : section.text.slice(0, -suffix.length);
      const sign: OverlaySign = {shape, state: 'limit', number, digits: number.length, name: strings.overlaySpeedLimitName.replace('{value}', unit === undefined ? number : `${number} ${unit}`)};
      return {...base, value: number, ...(unit === undefined ? {} : {unit}), sign};
    }
    let value = available ? section.text : DASH;
    if (available) {
      if (section.id === 'game-time') {
        value = localizeGameTimeString(value, language);
      } else if (section.id === 'deadline' || section.id === 'mandatory-break' || section.id === 'rest-state') {
        value = localizeDeadlineString(value, language);
      } else if (['sdk-consumption', 'range', 'distance-driven', 'distance-remaining', 'expected-income'].includes(section.id)) {
        value = localizedMeasurement(value, language);
      }
    }
    // ET-052: the validated urgency (the overlay preload strips any other) and the state word for the accessible name.
    const urgency = available && section.id === 'mandatory-break' && (section.urgency === 'soon' || section.urgency === 'due') ? section.urgency : undefined;
    // Cargo detail is the numeric cargo-mass field (SECTION_FIELDS); name/company details retain SDK bytes.
    return {...base, value,
      ...(urgency ? {urgency, urgencyName: urgency === 'due' ? strings.overlayBreakDue : strings.overlayBreakSoon} : {}),
      ...(available && section.detail ? {detail: section.id === 'cargo' ? localizedMeasurement(section.detail, language) : section.detail, detailTestId: `overlay-${section.id}-detail`} : {}),
      ...(available && section.ring !== undefined ? {ring: section.ring} : {})};
  });
  const byId = new Map(items.map(item => [item.id, item]));
  const groups = OVERLAY_GROUPS.map(group => {
    const order = presentation.layout === 'strip' ? STRIP_SECTION_IDS.filter(id => group.sections.includes(id)) : group.sections;
    return {id: group.id, items: order.flatMap(id => byId.get(id) ?? [])};
  }).filter(group => group.items.length > 0);
  const gaugeShown = items.some(item => CLUSTER_GAUGE_SECTIONS.has(item.id));
  const tags: OverlayTag[] = [];
  if (presentation.freshness === 'stale') tags.push({id: 'stale', testId: 'overlay-tag-stale', text: strings.overlayStale});
  else if (presentation.freshness === 'unavailable') tags.push({id: 'no-signal', testId: 'overlay-tag-no-signal', text: strings.overlayNoSignal});
  else if (presentation.paused) tags.push({id: 'paused', testId: 'overlay-tag-paused', text: strings.overlayPaused});
  if (presentation.origin === 'synthetic' || presentation.origin === 'replay')
    tags.push({id: 'origin', testId: 'overlay-tag-origin', text: presentation.origin === 'synthetic' ? strings.overlaySynthetic : strings.overlayReplay});
  const qualification = presentation.qualification === undefined ? undefined : sanitizeOverlayQualification(presentation.qualification);
  const qualificationLabel = presentation.layout === 'strip' ? OVERLAY_QUALIFICATION_CAPTIONS.short : OVERLAY_QUALIFICATION_CAPTIONS.full;
  const qualificationVerdict = qualification === 'pass' ? strings.overlayQualificationPass
    : qualification === 'fail' ? strings.overlayQualificationFail : strings.overlayQualificationUnavailable;
  return {
    layout: presentation.layout, source: presentation.source, origin: presentation.origin, status: presentation.status, freshness: presentation.freshness,
    paused: presentation.paused, dim: presentation.freshness !== 'current', tags, items, groups,
    ...(gaugeShown ? {gauge: {speed: byId.get('speed'), gear: byId.get('gear'), rpm: byId.get('rpm')}} : {}),
    // ET-084: the speed limit sign sits on the gauge or in its place, never in the side panel.
    panel: items.filter(item => !CLUSTER_GAUGE_SECTIONS.has(item.id) && !item.sign),
    hardMode: overlayHardModeItem(presentation.hardMode, language),
    ...(qualification === undefined ? {} : {qualification: {cue: qualification, label: qualificationLabel,
      name: `${qualificationLabel}. ${qualificationVerdict}`}}),
    backgroundOpacity: isOverlayOpacity(presentation.backgroundOpacity) ? presentation.backgroundOpacity : DEFAULT_OVERLAY_OPACITY,
    editing: presentation.editing === true, contentAnchorY: contentAnchorY(presentation)
  };
}

/**
 * Card hierarchy uses precisely the reserved rows, including every subset of speed/gear/RPM. The speed limit sign (ET-084)
 * joins the hero in its own slot, so it is neither a hero part nor a row.
 */
export function overlayCardParts(view: Pick<OverlayView, 'items'>) {
  const hero = view.items.filter(item => CLUSTER_GAUGE_SECTIONS.has(item.id));
  const sign = view.items.find(item => item.sign);
  return {hero, sign, rows: view.items.filter(item => !CLUSTER_GAUGE_SECTIONS.has(item.id) && !item.sign), heroHeight: cardHeroHeightCss(hero.length, sign !== undefined)};
}
