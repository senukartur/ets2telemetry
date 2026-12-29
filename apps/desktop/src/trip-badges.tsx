import React from 'react';
import {Bomb, Check, Circle, CircleHelp, Clock, Construction, Cylinder, Flame, FlameKindling, FlaskConical, Gem, Globe, Package, Skull, TriangleAlert, Truck, UserRound, UsersRound, Weight, Wine, X, Zap, type LucideIcon} from 'lucide-react';
import type {AdrClass, AppLanguage, CargoClassification, JournalOutcome} from '../../../packages/contracts/src';
import {Badge} from './components/ui/badge';
import {cargoAdrClassName, t} from './i18n';
import type {JournalBadge, JournalJobBadge, JournalJobLine, JournalModeBadge} from './journal-view';

const ADR_ICONS: Record<AdrClass, LucideIcon> = {
  1: Bomb,
  2: Cylinder,
  3: Flame,
  4: FlameKindling,
  6: Skull,
  8: FlaskConical,
};

const heavyCargo = (value: CargoClassification) => value.overweight || value.oversize || value.groups.includes('oversize');
/** Whether CargoBadges shows anything for these characteristics. */
export const hasCargoBadges = (value: CargoClassification) => value.adr.state === 'class' || heavyCargo(value) || value.fragile || value.valuable;
export function CargoBadges({value, language, compact = false}: {value?: CargoClassification; language: AppLanguage; compact?: boolean}) {
  if (!value) return null;
  const badges: {id: 'adr' | 'heavy' | 'fragile' | 'valuable'; text: string; Icon: LucideIcon}[] = [];
  if (value.adr.state === 'class') {
    const adrClass = value.adr.class;
    badges.push({id: 'adr', text: cargoAdrClassName(adrClass, language), Icon: ADR_ICONS[adrClass]});
  }
  if (heavyCargo(value)) badges.push({id: 'heavy', text: t('cargo.heavy', undefined, language), Icon: Weight});
  if (value.fragile) badges.push({id: 'fragile', text: t('cargo.fragile', undefined, language), Icon: Wine});
  if (value.valuable) badges.push({id: 'valuable', text: t('cargo.valuable', undefined, language), Icon: Gem});
  return badges.length ? <span className="yu-cargo-badges" data-testid="cargo-badges" data-layout={compact ? 'compact' : 'full'}>
    {badges.map(({id, text, Icon}) => {
      const isAdr = id === 'adr';
      const label = isAdr ? t('cargo.adr', {v: text}, language) : text;
      return <Badge key={id} variant={isAdr ? 'warn' : 'neutral'} data-cargo-classification={id}
        {...(compact || isAdr ? {role: 'img', 'aria-label': label, title: label} : {})}>
        <Icon aria-hidden="true" />{(!compact || isAdr) && <span>{compact ? 'ADR' : text}</span>}
      </Badge>;
    })}
  </span> : null;
}

/** One presentation in the Journal, trip header and Live. Explanations stay outside the fixed-height badge. */
function BadgeLabel({children, note, noteTestId}: {children: React.ReactNode; note?: string | null; noteTestId?: string}) {
  return note ? <span className="yu-badge-label">{children}<small className="yu-badge-note" data-testid={noteTestId}>{note}</small></span> : children;
}

/**
 * `compact` is the Journal row form of a badge: one line, nothing below it. An icon-only badge names itself for assistive
 * technology and in its title; a labelled one keeps its note in the title and in hidden text beside it.
 */
export function ModeBadge({mode, testId, compact = false}: {mode: Pick<JournalModeBadge, 'kind' | 'text' | 'tone'>; testId?: string; compact?: boolean}) {
  const [label, ...notes] = mode.text.split(' · ');
  const Identity = mode.kind === 'single-player' ? UserRound : ['truckersmp', 'haulmp', 'convoy'].includes(mode.kind) ? UsersRound : CircleHelp;
  const Icon = mode.tone === 'warn' ? TriangleAlert : Identity;
  // The icon form has no room for the warning triangle and the mode: it keeps the mode's own icon and flags the weak evidence with a corner mark.
  if (compact) return <Badge variant={mode.tone} className={mode.tone === 'warn' ? 'yu-badge-icon yu-badge-flag' : 'yu-badge-icon'} role="img" aria-label={mode.text} title={mode.text} data-testid={testId} data-kind={mode.kind}><Identity aria-hidden="true" /></Badge>;
  return <BadgeLabel note={notes.length ? ` · ${notes.join(' · ')}` : null}><Badge variant={mode.tone} data-testid={testId} data-kind={mode.kind}>
    <Icon aria-hidden="true" /><span>{label}</span></Badge></BadgeLabel>;
}

export function JobTypeBadge({job, language, testId, noteTestId, compact = false}: {job: JournalJobBadge | JournalJobLine; language: AppLanguage; testId?: string; noteTestId?: string; compact?: boolean}) {
  const [label, ...notes] = job.text.split(' · ');
  const unknown = job.kind === 'unavailable' || job.kind === 'other';
  const Icon = job.kind === 'world-of-trucks' ? Globe : job.kind === 'quick-job' ? Zap : job.kind === 'cargo-market' ? Package : job.kind === 'freight-market' ? Truck : CircleHelp;
  const note = unknown ? job.text : 'sub' in job ? job.sub : notes.join(' · ');
  const shown = unknown ? t(job.kind === 'other' ? 'j.otherJobType' : 'j.unknownJobType', undefined, language) : label;
  const badge = <Badge variant={job.kind === 'world-of-trucks' ? 'info' : 'neutral'} data-testid={testId} data-kind={job.kind} {...(compact ? {title: note ? `${shown} · ${note}` : shown} : {})}>
    <Icon aria-hidden="true" /><span>{shown}</span></Badge>;
  if (compact) return <>{badge}{note ? <span className="sr-only" data-testid={noteTestId}>{note}</span> : null}</>;
  return <BadgeLabel note={note} noteTestId={noteTestId}>{badge}</BadgeLabel>;
}

export function CompletenessBadge({badge, testId, compact = false}: {badge: JournalBadge; testId?: string; compact?: boolean}) {
  const Icon = badge.variant === 'secondary' ? Check : badge.variant === 'destructive' ? TriangleAlert : CircleHelp;
  return <Badge variant={badge.variant === 'secondary' ? 'ok' : badge.variant === 'destructive' ? 'warn' : 'neutral'} data-testid={testId} {...(compact ? {title: badge.text} : {})}>
    <Icon aria-hidden="true" /><span>{badge.text}</span></Badge>;
}

/** `late` marks a delivery after the job's deadline. */
export function OutcomeBadge({outcome, text, testId, late = false, compact = false}: {outcome: JournalOutcome; text: string; testId?: string; late?: boolean; compact?: boolean}) {
  const [label, ...notes] = text.split(' — ');
  const Icon = late ? Clock : outcome === 'delivered' ? Check : outcome === 'cancelled' ? X : outcome === 'open' ? Circle : CircleHelp;
  const note = notes.length ? ` — ${notes.join(' — ')}` : null;
  const badge = <Badge variant={late ? 'warn' : outcome === 'delivered' ? 'ok' : outcome === 'cancelled' ? 'error' : 'neutral'} data-testid={testId} {...(compact ? {title: text} : {})}>
    <Icon aria-hidden="true" /><span>{label}</span></Badge>;
  if (compact) return <>{badge}{note ? <span className="sr-only">{note}</span> : null}</>;
  return <BadgeLabel note={note}>{badge}</BadgeLabel>;
}

export function SpecialTransportBadge({text, testId, compact = false}: {text: string; testId?: string; compact?: boolean}) {
  if (compact) return <Badge variant="warn" className="yu-badge-icon" role="img" aria-label={text} title={text} data-testid={testId}><Construction aria-hidden="true" /></Badge>;
  return <Badge variant="warn" data-testid={testId}><Construction aria-hidden="true" /><span>{text}</span></Badge>;
}

export function ProfileBadge({text, testId}: {text: string; testId?: string}) {
  return <Badge variant="neutral" data-testid={testId}><CircleHelp aria-hidden="true" /><span>{text}</span></Badge>;
}
