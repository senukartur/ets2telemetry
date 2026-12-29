import React from 'react';
import {ArrowDown, ArrowUp, ArrowUpDown, Hourglass} from 'lucide-react';
import type {AppLanguage, JournalGame, JournalTripsQuery, JournalTripSync} from '../../../packages/contracts/src';
// Relative imports, so that renderer tests load the table without the '@' alias (like shell/settings-layout.tsx).
import {Badge} from './components/ui/badge';
import {Table, TableBody, TableCell, TableHead, TableHeader, TableRow} from './components/ui/table';
import {JournalSyncBadge} from './dashboard-upload/journal-sync';
import {JournalQualificationBadge} from './qualification/journal-result';
import {HardModeBadge} from './hard-mode/card';
import {t} from './i18n';
import {InfoHint} from './info-hint';
import type {JournalTripRow} from './journal-view';
import {CargoBadges, CompletenessBadge, JobTypeBadge, ModeBadge, OutcomeBadge, SpecialTransportBadge} from './trip-badges';

/**
 * The trip table (ET-076): one line per trip. It only presents the rows of one journal page: the row texts come from
 * journal-view.ts, and the site column exists only when the page carries sync facts. Every label stays in the markup;
 * shell.css hides some of them by the width of the table card (`@container journal`): below 1360 px the job type is an
 * icon and the companies are left to the cell's title, and from 1600 px the outcome, recording and site statuses are
 * labelled badges instead of icons. The container of the shadcn Table is the horizontal scroller for a narrower card;
 * the shell's content never scrolls sideways.
 */
export interface JournalOpenTrip {tripUuid: string; game: JournalGame}

type Sort = {sort: NonNullable<JournalTripsQuery['sort']>; direction: NonNullable<JournalTripsQuery['direction']>};
export function TripTable({rows, sync, language, onOpen, sort, onSort, busy}: {
  rows: readonly JournalTripRow[]; sync?: JournalTripSync; language: AppLanguage; onOpen: (trip: JournalOpenTrip) => void;
  sort?: Sort; onSort?: (value: Sort) => void; busy?: boolean;
}) {
  const text = (key: Parameters<typeof t>[0]) => t(key, undefined, language);
  const incomeHint = t('ui.moreAbout', {v: text('col.income')}, language);
  const columns = ['started', 'game', 'cargo', 'job', 'route', 'distance', 'income', 'outcome', 'recording', ...(sync ? ['site'] : [])];
  const sortable = (key: Sort['sort'], label: string) => {
    const active = sort?.sort === key, Icon = active ? sort.direction === 'asc' ? ArrowUp : ArrowDown : ArrowUpDown;
    return <TableHead className={key === 'distance' ? 'yu-journal-num' : undefined} aria-sort={active ? sort.direction === 'asc' ? 'ascending' : 'descending' : 'none'}><button type="button" className="yu-journal-sort" disabled={busy} data-testid={`journal-sort-${key}`} onClick={() => onSort?.({sort: key, direction: active ? sort.direction === 'desc' ? 'asc' : 'desc' : key === 'cargo' ? 'asc' : 'desc'})}>{label}<Icon aria-hidden="true" /></button></TableHead>;
  };
  return <Table className="yu-journal-table" data-testid="journal-table" data-has-site={Boolean(sync)}>
    <colgroup>{columns.map(column => <col key={column} className={`yu-journal-col-${column}`} />)}</colgroup><TableHeader><TableRow>
      {onSort ? sortable('started', text('col.started')) : <TableHead>{text('col.started')}</TableHead>}<TableHead>{text('col.game')}</TableHead>{onSort ? sortable('cargo', text('col.cargo')) : <TableHead>{text('col.cargo')}</TableHead>}
      {/* The narrow card shows the short name; the full one stays the header's accessible text. */}
      <TableHead className="yu-journal-job"><span className="yu-journal-full">{text('col.jobType')}</span><span className="yu-journal-short" aria-hidden="true">{text('col.jobShort')}</span></TableHead>
      <TableHead>{text('col.route')}</TableHead>{onSort ? sortable('distance', text('col.distance')) : <TableHead className="yu-journal-num">{text('col.distance')}</TableHead>}
      <TableHead className="yu-journal-num"><span className="yu-label-hint" style={{justifyContent: 'flex-end'}}>{text('col.income')}<InfoHint label={incomeHint}>{text('j.revenueNote')}</InfoHint></span></TableHead>
      <TableHead className="yu-journal-status">{text('col.outcome')}</TableHead><TableHead className="yu-journal-status">{text('col.recording')}</TableHead>
      {sync ? <TableHead className="yu-journal-status" data-testid="journal-sync-column">{text('col.sync')}</TableHead> : null}
    </TableRow></TableHeader><TableBody>
      {busy && rows.length === 0 ? Array.from({length: 8}, (_, index) => <TableRow key={index} aria-hidden="true">{columns.map(column => <TableCell key={column}><span className="yu-journal-skeleton" /></TableCell>)}</TableRow>) : null}
      {rows.map(row => {
        const site = sync?.rows.find(item => item.tripUuid === row.tripUuid);
        // The contract carries one sync row per trip; if one is missing anyway, the cell says unavailable instead of staying empty.
        const siteShown = sync ? site ?? {tripUuid: row.tripUuid, state: 'unavailable' as const, materialVersion: null, latestRevision: null, lastDurableUploadUtcMs: null, reason: null} : undefined;
        return <TableRow key={row.tripUuid} data-testid="journal-row" data-trip={row.tripUuid}>
          <TableCell data-testid="journal-row-started"><time title={row.started}>{row.startedLabel}</time></TableCell>
          <TableCell data-testid="journal-row-game"><div className="yu-journal-line"><Badge variant={row.gameId} data-testid="journal-row-game-name">{row.game}</Badge>
            <ModeBadge mode={row.mode} compact testId="journal-row-mode" /></div></TableCell>
          <TableCell><div className="yu-journal-line">
            {/* The cargo name opens the trip; the qualification medal sits right after the Hard Mode badge. */}
            <button type="button" className="yu-journal-open" title={row.cargo} aria-label={t('j.openTrip', {v: row.cargo}, language)} data-testid="journal-row-open" onClick={() => onOpen({tripUuid: row.tripUuid, game: row.gameId})}><span data-testid="journal-row-cargo">{row.cargo}</span></button>
            <CargoBadges value={row.cargoClassification} language={language} compact />
            {row.specialTransport ? <SpecialTransportBadge text={row.specialTransport} compact testId="journal-row-special" /> : null}
            {row.isHardMode ? <HardModeBadge short language={language} /> : null}
            {site ? <JournalQualificationBadge row={site} language={language} /> : null}
          </div></TableCell>
          <TableCell className="yu-journal-job"><JobTypeBadge job={row.jobType} language={language} compact testId="journal-row-job-type" noteTestId="journal-row-job-sub" /></TableCell>
          <TableCell title={[row.route, row.companies].filter(Boolean).join(' · ')}><div className="yu-journal-line yu-journal-route"><span data-testid="journal-row-route">{row.route}</span><small data-testid="journal-row-companies">{row.companies}</small></div></TableCell>
          <TableCell className="yu-journal-num" title={row.observedDistance} data-testid="journal-row-observed">{row.observedDistance}</TableCell>
          <TableCell className="yu-journal-num" title={row.expectedIncome} data-testid="journal-row-expected">{row.expectedIncome}</TableCell>
          <TableCell className="yu-journal-status" data-testid="journal-row-outcome"><OutcomeBadge outcome={row.outcomeKind} text={row.outcome} compact /></TableCell>
          <TableCell className="yu-journal-status"><div className="yu-journal-line"><CompletenessBadge badge={row.completeness} compact testId="journal-row-completeness" />
            {row.membership ? <span className="yu-journal-membership" data-testid="journal-row-membership"><InfoHint label={t('ui.moreAbout', {v: row.membership}, language)} icon={<Hourglass aria-hidden="true" />}><strong>{row.membership}.</strong> {text('j.membershipPendingHint')}</InfoHint></span> : null}</div></TableCell>
          {siteShown ? <TableCell className="yu-journal-status"><JournalSyncBadge row={siteShown} language={language} /></TableCell> : null}
        </TableRow>;
      })}
    </TableBody></Table>;
}
