import React from 'react';
import {Banknote, Check, ChevronRight, CircleHelp, Minus, Route, ShieldCheck, Truck, Weight, X} from 'lucide-react';
import type {AppLanguage, CargoClassification, JournalGame, JournalQualificationDetailRow} from '../../../packages/contracts/src';
import type {JournalSyncRow} from '../../../packages/contracts/src/journal';
import type {QualificationResult} from '../../../packages/contracts/src/qualification';
// Relative imports, so that renderer tests load the page without the '@' alias (like journal-table.tsx).
import {Badge} from './components/ui/badge';
import {JournalSyncBadge} from './dashboard-upload/journal-sync';
import {JournalQualificationResult, qualificationResultLabel} from './qualification/journal-result';
import {qualificationCopy, qualificationRuleRows} from './qualification/view';
import {journalSyncView} from './dashboard-upload/view';
import {HardModeBadge} from './hard-mode/card';
import {t} from './i18n';
import {InfoHint} from './info-hint';
import {journalSiteSaved, localTime, type JournalCompletenessText, type JournalDetailText, type JournalSection, type JournalSideRow, type JournalTextOptions, type JournalTimelineItem} from './journal-view';
import type {TripConditionState, TripHistoryItem, TripKpiId, TripPageValues} from './screens/journal-tiles';
import {CargoBadges, hasCargoBadges, CompletenessBadge, JobTypeBadge, ModeBadge, OutcomeBadge, ProfileBadge, SpecialTransportBadge} from './trip-badges';

/**
 * The trip page (ET-077; redesigned after the Dashboard's trip page). These components only present text that
 * journal-view.ts and journal-tiles.ts built. The first screen keeps what a driver reads: the route, the site's decision,
 * four totals, the cargo, the conditions, the money and a short history. Charts, samples, completeness intervals, the
 * full timeline and every recorded field stay under Technical details. journal.tsx owns the reads and the actions.
 */

/** The route as the heading, with the chips. The accessible trip title stays for readers that name the trip by its game. */
export function TripHeading({game, isHardMode, title, text, language}: {game: JournalGame; isHardMode: boolean; title: string; text: JournalDetailText; language: AppLanguage}) {
  return <div className="yu-trip-heading">
    <div className="yu-trip-titleline">
      <h1 data-testid="trip.header.title">{title}</h1>
      <OutcomeBadge outcome={text.outcomeKind} text={text.outcome} testId="journal-detail-outcome" />
    </div>
    <div className="yu-trip-chips">
      <Badge variant={game}>{game.toUpperCase()}</Badge>
      <ModeBadge mode={text.mode} testId="journal-detail-mode" />
      <JobTypeBadge job={text.jobType} language={language} compact={text.jobType.kind === 'world-of-trucks'} testId="journal-detail-job-type" />
      {text.specialTransport ? <SpecialTransportBadge text={text.specialTransport} testId="journal-detail-special" /> : null}
      <CompletenessBadge badge={text.completeness} testId="journal-detail-completeness" />
      {isHardMode ? <HardModeBadge language={language} /> : null}
      {text.membership ? <>
        <ProfileBadge text={text.membership} testId="journal-detail-membership" />
        <InfoHint testId="journal-detail-membership-hint" label={t('ui.moreAbout', {v: text.membership}, language)}>{t('j.membershipPendingHint', undefined, language)}</InfoHint>
      </> : null}
    </div>
    <p className="sr-only" data-testid="journal-detail-title">{text.title}</p>
  </div>;
}

const verdictTone = (result: QualificationResult | null): TripHistoryItem['tone'] => {
  const assessment = result?.assessment;
  return assessment?.availability !== 'retained' ? 'neutral' : assessment.outcome === 'pass' ? 'ok' : assessment.outcome === 'fail' ? 'error' : 'neutral';
};
/**
 * The site's decision on the trip, as on the Dashboard: the verdict, the requirements it failed and when it was made. The
 * rules, the company decision and the credit stay one click away; a decision never reads as company acceptance.
 */
export function TripQualificationBanner({row, language, timeZone}: {row: JournalQualificationDetailRow; language: AppLanguage; timeZone?: string}) {
  const decoration = row.qualification;
  if (!decoration) return null;
  // The verdict is the current assessment; the latest metadata only carries the company decision and the credit.
  const result = decoration.current, assessment = result?.assessment ?? null, tone = verdictTone(result);
  const failed = assessment?.availability === 'retained' && assessment.limits
    ? qualificationRuleRows(assessment.limits, assessment.rules, assessment.trailerDisplay, language).filter(rule => rule.result === 'fail').map(rule => rule.label) : [];
  const Icon = tone === 'ok' ? Check : tone === 'error' ? X : CircleHelp;
  return <section className="yu-trip-verdict-banner" data-tone={tone} data-testid="trip.qualification" aria-label={t('tr.site', undefined, language)}>
    <span className="yu-trip-verdict-icon"><Icon aria-hidden="true" /></span>
    <div className="yu-trip-verdict-body">
      <strong data-testid="trip.qualification.verdict">{qualificationResultLabel(result, language)}</strong>
      {failed.length ? <p data-testid="trip.qualification.failed">{t('tr.qualFailed', {v: failed.join(', ')}, language)}</p> : null}
      {assessment ? <p className="yu-trip-note"><time dateTime={assessment.decidedAt}>{localTime(Date.parse(assessment.decidedAt), timeZone)}</time></p> : null}
      <details className="yu-trip-verdict-rules" data-testid="trip.qualification.rules">
        <summary><ChevronRight aria-hidden="true" />{t('tr.qualRules', undefined, language)}</summary>
        <JournalQualificationResult row={row} language={language} />
      </details>
    </div>
  </section>;
}

const KPI_ICONS: Record<TripKpiId, typeof Route> = {distance: Route, money: Banknote, mass: Weight, damage: ShieldCheck};

/** The route card: where the job started and ended, the leg between them and the four totals without explanations. */
export function TripRoute({page, language}: {page: TripPageValues; language: AppLanguage}) {
  return <section className="yu-trip-card yu-trip-route-card" data-testid="trip.route" aria-label={t('tr.kpis', undefined, language)}>
    <div className="yu-trip-route">
      <div className="yu-trip-place" data-testid="trip.route.from"><strong>{page.from.city}</strong><span>{page.from.company}</span><small>{page.from.time}</small></div>
      <div className="yu-trip-leg">
        <span data-testid="trip.route.leg">{page.leg}</span>
        <span className="yu-trip-leg-line" aria-hidden="true"><i /><Truck /><i /></span>
        <small data-testid="trip.route.status">{page.status}</small>
      </div>
      <div className="yu-trip-place" data-testid="trip.route.to"><strong>{page.to.city}</strong><span>{page.to.company}</span><small>{page.to.time}</small></div>
    </div>
    <div className="yu-trip-kpis" data-testid="trip.tiles">
      {page.kpis.map(kpi => {
        const Icon = KPI_ICONS[kpi.id];
        return <div key={kpi.id} className="yu-trip-kpi" data-kpi={kpi.id} data-testid={`trip.tile.${kpi.id}`}>
          <span className="yu-trip-kpi-icon"><Icon aria-hidden="true" /></span>
          <div><span>{kpi.label}</span><strong data-tone={kpi.tone ?? undefined}>{kpi.value}</strong>{kpi.partial ? <small>{kpi.partial}</small> : null}</div>
        </div>;
      })}
    </div>
  </section>;
}

function Rows({rows, testId}: {rows: readonly JournalSideRow[]; testId: string}) {
  return <>{rows.map(row => <div className="yu-trip-row" key={row.id}><dt>{row.label}</dt><dd data-testid={`${testId}.${row.id}`}>{row.value}</dd></div>)}</>;
}
function InfoCard({title, testId, children}: {title: string; testId: string; children: React.ReactNode}) {
  return <section className="yu-trip-card yu-trip-info" data-testid={testId} aria-label={title}><h2>{title}</h2>{children}</section>;
}

/** The cargo with its characteristics and the full ADR class name, then the trailers and the truck. */
export function TripCargo({page, classification, language}: {page: TripPageValues; classification?: CargoClassification; language: AppLanguage}) {
  const badges = classification && hasCargoBadges(classification) ? <CargoBadges value={classification} language={language} /> : null;
  return <InfoCard title={t('tr.cargoCard', undefined, language)} testId="trip.cargo">
    <dl>
      <div className="yu-trip-row"><dt>{t('tr.cargo', undefined, language)}</dt><dd data-testid="trip.cargo.name">{page.cargo.name}</dd></div>
      <div className="yu-trip-row"><dt>{t('tr.properties', undefined, language)}</dt><dd data-testid="trip.cargo.properties">
        {badges ?? t(classification ? 'tr.noProps' : 'tr.unknownProps', undefined, language)}
      </dd></div>
      <Rows rows={page.cargo.rows} testId="trip.vehicle" />
    </dl>
  </InfoCard>;
}

const CONDITION_ICONS = {pass: Check, fail: X, unknown: Minus};
const CONDITION_VARIANTS = {pass: 'ok', fail: 'error', unknown: 'neutral'} as const;

function ConditionStatus({state, label}: {state: TripConditionState; label: string}) {
  const Icon = CONDITION_ICONS[state];
  return <Badge variant={CONDITION_VARIANTS[state]} className="yu-badge-icon" role="img" aria-label={label} title={label}>
    <Icon aria-hidden="true" />
  </Badge>;
}

function TripQualificationCondition({qualification, language}: {qualification: JournalQualificationDetailRow['qualification']; language: AppLanguage}) {
  const result = qualification?.current ?? null, assessment = result?.assessment;
  const state = assessment?.availability === 'retained' ? assessment.outcome ?? 'unknown' : 'unknown';
  const copy = qualificationCopy[language], subject = t('tr.qualification', undefined, language);
  const label = result || qualification?.awaiting ? qualificationResultLabel(result, language) : copy.unavailable;
  const rules = assessment?.availability === 'retained' && assessment.limits && assessment.rules.length
    ? qualificationRuleRows(assessment.limits, assessment.rules, assessment.trailerDisplay, language) : [];
  const summary = rules.length > 0
    ? t('tr.qualMet', {n: rules.filter(rule => rule.result === 'pass').length, total: rules.length}, language) : label;
  return <div className="yu-trip-row">
    <dt>{subject}</dt>
    <dd className="yu-trip-qualification-value" data-testid="trip.conditions.qualification">
      <ConditionStatus state={state} label={label} />
      <InfoHint label={t('ui.moreAbout', {v: subject}, language)} testId="trip.conditions.qualification.hint" side="bottom" align="end">
        <strong className="block">{summary}</strong>
        {rules.length > 0 ? <span className="grid gap-1" role="list">
          {rules.map(rule => {
            const state = rule.result ?? 'unknown', Icon = CONDITION_ICONS[state];
            return <span className="yu-trip-qualification-rule" data-state={state} role="listitem" key={rule.id}>
              <Icon aria-hidden="true" />
              <span>{rule.label}<span className="sr-only"> · {copy[state]}</span>
                <span className="block text-xs text-muted-foreground">{rule.observed ? `${copy.observed} ${rule.observed} · ` : ''}{copy.limits} ${rule.limit}</span>
              </span>
            </span>;
          })}
        </span> : null}
        {assessment?.availability === 'retained' && assessment.eventExempt ? <span className="block">{copy.exempt}</span> : null}
      </InfoHint>
    </dd>
  </div>;
}

/** How the trip was played and recorded, with separate upload and qualification indicators for the site. */
export function TripConditions({conditions, site, qualification, serverConfigured, language}: {
  conditions: TripPageValues['conditions']; site: JournalSyncRow | null;
  qualification: JournalQualificationDetailRow['qualification']; serverConfigured: boolean; language: AppLanguage;
}) {
  const {mode, jobType, hardMode, completeness} = conditions;
  const hardModeLabel = t(hardMode === 'pass' ? 'tr.hmYes' : hardMode === 'fail' ? 'tr.hmNo' : 'tr.hmNone', undefined, language);
  return <InfoCard title={t('tr.conditions', undefined, language)} testId="trip.conditions">
    <dl>
      <div className="yu-trip-row"><dt>{t('tr.gameMode', undefined, language)}</dt><dd><ModeBadge mode={mode} testId="trip.conditions.gameMode" /></dd></div>
      <div className="yu-trip-row"><dt>{t('tr.jobType', undefined, language)}</dt><dd><JobTypeBadge job={jobType} language={language} compact={jobType.kind === 'world-of-trucks'} testId="trip.conditions.jobType" /></dd></div>
      <div className="yu-trip-row"><dt>{t('hm.title', undefined, language)}</dt><dd data-testid="trip.conditions.hardMode"><ConditionStatus state={hardMode} label={hardModeLabel} /></dd></div>
      <div className="yu-trip-row"><dt>{t('tr.recording', undefined, language)}</dt><dd><CompletenessBadge badge={completeness} testId="trip.conditions.recording" /></dd></div>
      {site ? <div className="yu-trip-row"><dt>{t('tr.site', undefined, language)}</dt><dd><JournalSyncBadge row={site} language={language} testId="trip.site.state" /></dd></div> : null}
      {serverConfigured ? <TripQualificationCondition qualification={qualification} language={language} /> : null}
    </dl>
  </InfoCard>;
}

/** Expected income, every charge category, the fuel used and the refuels. `charges` lists each charge when it opens. */
export function TripMoney({page, language, charges}: {page: TripPageValues; language: AppLanguage; charges?: (open: boolean) => React.ReactNode}) {
  const [open, setOpen] = React.useState(false);
  return <InfoCard title={t('tr.moneyFuel', undefined, language)} testId="trip.money">
    <dl><Rows rows={page.money.rows} testId="trip.money" /></dl>
    {charges && page.money.charges !== 0 ? <details className="yu-trip-charges" data-testid="trip.charges" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary data-testid="trip.charges.toggle"><ChevronRight aria-hidden="true" />{t('tr.charges', undefined, language)}</summary>
      {charges(open)}
    </details> : null}
    {page.money.notes.map(note => <p className="yu-trip-note" key={note}>{note}</p>)}
  </InfoCard>;
}

/** The key moments of the trip, oldest first, and the site's decision when there is one. */
export function TripHistory({items, site, language, timeZone}: {items: readonly TripHistoryItem[]; site: JournalQualificationDetailRow | null; language: AppLanguage; timeZone?: string}) {
  const result = site?.qualification?.current ?? null;
  const decided: TripHistoryItem | null = result?.assessment ? {id: 'site', tone: verdictTone(result),
    text: t('tr.hSite', {v: qualificationResultLabel(result, language)}, language), time: localTime(Date.parse(result.assessment.decidedAt), timeZone)} : null;
  return <InfoCard title={t('tr.history', undefined, language)} testId="trip.history">
    <ol className="yu-trip-history">{[...items, ...(decided ? [decided] : [])].map(item => <li key={item.id} data-tone={item.tone} data-testid={`trip.history.${item.id}`}>
      <span>{item.text}</span>{item.time ? <small>{item.time}</small> : null}
    </li>)}</ol>
  </InfoCard>;
}

/** Technical details, closed by default. `children` renders only while open, so the charts and tables read nothing before. */
export function TripTechnical({language, always, children}: {language: AppLanguage; always: React.ReactNode; children: (open: boolean) => React.ReactNode}) {
  const [open, setOpen] = React.useState(false);
  return <details className="yu-trip-technical" data-testid="trip.technical" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary data-testid="trip.technical.toggle"><span><ChevronRight aria-hidden="true" />{t('tr.technical', undefined, language)}</span><small>{t('tr.technicalNote', undefined, language)}</small></summary>
    <div className="yu-trip-technical-body">{children(open)}{always}</div>
  </details>;
}

function SideCard({title, testId, badge, children}: {title: string; testId: string; badge?: React.ReactNode; children: React.ReactNode}) {
  return <section className="yu-trip-card" data-testid={testId} aria-label={title}>
    <div className="yu-trip-card-head"><h2>{title}</h2>{badge}</div>
    <div className="yu-trip-card-body">{children}</div>
  </section>;
}
/**
 * The site card, only for a trip whose list row carried validated sync facts of the current owner. The upload state says
 * what the app sent and the site saved; whether the company accepts a trip is decided on the site and is never implied.
 */
export function TripSite({row, language, options}: {row: JournalSyncRow; language: AppLanguage; options?: JournalTextOptions}) {
  const saved = journalSiteSaved(row, {...options, language});
  return <SideCard title={t('tr.site', undefined, language)} testId="trip.site" badge={<JournalSyncBadge row={row} language={language} testId="trip.site.badge" />}>
    {saved ? <p data-testid="trip.site.saved">{saved}</p> : null}
    <p className="yu-trip-note" data-testid="trip.site.note">{t('j.syncNote', undefined, language)}</p>
    <p className="yu-trip-note" data-testid="trip.site.hint">{journalSyncView(row, language).hint}</p>
  </SideCard>;
}

/** Timeline rows. Each keeps the event table's five cells in order, so the eventSeq and the attribution stay on the row. */
export function TripTimelineList({items}: {items: readonly JournalTimelineItem[]}) {
  return <ol className="yu-trip-timeline">{items.map(item => <li key={item.key} className="yu-trip-event" data-tone={item.tone}
    data-testid={item.kind === 'event' ? 'journal-event-row' : item.kind === 'gap' ? 'journal-timeline-gap' : 'journal-timeline-refuel'} data-item-key={item.key} {...(item.kind === 'event' ? {'data-event-seq': item.eventSeq} : {})}>
    <span data-cell="seq" className="yu-trip-event-seq">{item.eventSeq}</span><span data-cell="time" className="yu-trip-event-time">{item.time}</span>
    <span data-cell="type" className="yu-trip-event-type">{item.type}</span><span data-cell="detail" className="yu-trip-event-detail">{item.detail}</span>
    <span data-cell="attribution" className="yu-trip-event-who">{item.attribution}</span>
  </li>)}</ol>;
}

/** The recorded and gap aggregate above the paged interval table. The bar is a total, not a time axis. */
export function TripCompleteness({text, language}: {text: JournalCompletenessText; language: AppLanguage}) {
  const {bar} = text;
  return <div className="yu-trip-completeness" data-testid="trip.completeness">
    <div className="yu-trip-bar" role="img" aria-label={bar.label} data-testid="trip.completeness.bar">
      {bar.recordedSeconds > 0 ? <span className="yu-trip-bar-recorded" style={{flexGrow: bar.recordedSeconds}} /> : null}
      {bar.gapCount > 0 ? <span className="yu-trip-bar-gap" style={{flexGrow: bar.gapSeconds}} /> : null}
    </div>
    <dl>
      <div className="yu-trip-row"><dt>{t('tr.ivRecorded', undefined, language)}</dt><dd data-testid="trip.completeness.recorded">{text.recorded}</dd></div>
      <div className="yu-trip-row"><dt>{t('tr.ivGap', undefined, language)}</dt><dd data-testid="trip.completeness.gaps">{text.gaps}</dd></div>
      <div className="yu-trip-row"><dt>{t('tr.ivNoSamples', undefined, language)}</dt><dd data-testid="trip.completeness.withoutSamples">{bar.gaps}</dd></div>
      <div className="yu-trip-row"><dt>{t('tr.ivCount', undefined, language)}</dt><dd data-testid="trip.completeness.intervals">{text.intervals}</dd></div>
    </dl>
    <p className="yu-trip-note" data-testid="trip.completeness.recordedNote">{text.recordedNote}</p>
    {text.partial ? <p className="yu-trip-note" data-testid="trip.completeness.partial">{text.partial}</p> : null}
    <p className="yu-trip-note">{text.note}</p>
  </div>;
}

/** Every J13 field, collapsed below the page. The rows stay in the document while closed, so the page is not a summary only. */
export function TripFields({sections, language}: {sections: readonly JournalSection[]; language: AppLanguage}) {
  return <details className="yu-trip-fields" data-testid="trip.fields">
    <summary data-testid="trip.fields.toggle"><ChevronRight aria-hidden="true" />{t('tr.allFields', undefined, language)}</summary>
    <div className="yu-trip-fields-grid">{sections.map(section => <section key={section.id} className="yu-trip-section" data-testid={`journal-section-${section.id}`}>
      <h3>{section.title}</h3>
      {section.fields.length ? <dl>{section.fields.map(field => <div key={field.id} className="yu-trip-row">
        <dt>{field.label}{field.note ? <span className="yu-trip-field-note"> ({field.note})</span> : null}</dt>
        <dd data-testid={`journal-field-${section.id}-${field.id}`}>{field.value}</dd>
      </div>)}</dl> : null}
      {section.notes.map(note => <p key={note} className="yu-trip-note" data-testid={`journal-section-${section.id}-note`}>{note}</p>)}
    </section>)}</div>
  </details>;
}
