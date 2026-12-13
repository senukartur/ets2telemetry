import React, {Fragment} from 'react';
import {Medal} from 'lucide-react';
import {StatusCue, HardModeIcon, SectionIcon, TagIcon} from './overlay-icons';
import {STRIP_FIXED_WIDTH_SECTIONS, STRIP_STATUS_MAX_WIDTH_CSS, STRIP_ITEM_MAX_WIDTH_CSS, STRIP_TAG_MAX_WIDTH_CSS} from './overlay-strip';
import {overlayCardParts, type OverlayHardModeItem, type OverlayItem, type OverlayTag, type OverlayView} from './overlay-view';

/** Ring geometry of the cluster's RPM gauge in SVG user units. */
const RING_RADIUS = 40, RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
/** The cluster's outer speed ring (ET-045f): the speed arc lies on the speed track. */
const SPEED_RING_RADIUS = 52, SPEED_RING_CIRCUMFERENCE = 2 * Math.PI * SPEED_RING_RADIUS;

/** `data-reserve` (ET-045d) lets the strip's CSS reserve the widest expected value invisibly; the text stays the value. */
function Value({item}: {item: OverlayItem}) {
  return <span className="overlay-value-group">
    <strong className="overlay-value" data-testid={item.testId} data-reserve={item.reserve}>{item.value}</strong>
    {item.unit ? <span className="overlay-unit" data-testid={`${item.testId}-unit`}>{item.unit}</span> : null}
    {item.detail ? <span className="overlay-detail" data-testid={item.detailTestId}>{item.detail}</span> : null}
  </span>;
}
/** The card and cluster row value of the Hard Mode indicator ("13/13", "N/13", empty or "lost") and its cue slot (ET-070). */
function HardModeValue({item}: {item: OverlayHardModeItem}) {
  return <span className="overlay-value-group"><strong className="overlay-value">{item.rowValue}</strong><StatusCue cue={item.cue} /></span>;
}

function QualificationIndicator({item, layout}: {item: OverlayView['qualification']; layout: OverlayView['layout']}) {
  if (!item) return null;
  const marks = {'data-testid': 'overlay-qualification', 'data-state': item.cue, 'aria-label': item.name, role: 'img'} as const;
  const cue = <StatusCue cue={item.cue === 'pass' ? 'check' : item.cue === 'fail' ? 'cross' : 'none'} />;
  const medal = <Medal className="overlay-icon" size={layout === 'strip' ? 16 : 14} aria-hidden="true" focusable="false" />;
  if (layout === 'strip') return <span className="overlay-item overlay-group-start overlay-qualification" {...marks}>
    {medal}<span className="overlay-value">{item.label}</span>{cue}
  </span>;
  if (layout === 'card') return <div className="overlay-row overlay-qualification" {...marks}>
    <dt>{medal}{item.label}</dt><dd><span className="overlay-value-group">{cue}</span></dd>
  </div>;
  if (layout === 'cluster') return <div className="overlay-panel-row overlay-qualification" {...marks}>
    <span className="overlay-label">{medal}{item.label}</span><span className="overlay-value-group">{cue}</span>
  </div>;
  return <div className="overlay-hud-line overlay-qualification" {...marks}>
    {medal}<span className="overlay-label">{item.label}</span>{cue}
  </div>;
}
/**
 * The next mandatory break's urgency marks (ET-052 MB10): `data-urgency` (the stylesheet colours soon orange and due red
 * and underlines due; a soon value has colour as its only visible cue) and an accessible name made of the label, the value and the state
 * word ("Break: 1 h 35 min, soon"). Nothing is set
 * for any other item, so their markup is unchanged.
 */
function urgencyMarks(item: OverlayItem, name: string): {'data-urgency'?: string; 'aria-label'?: string} {
  return item.urgency ? {'data-urgency': item.urgency, 'aria-label': `${name}: ${item.value}, ${item.urgencyName}`} : {};
}
/**
 * The fixed Hard Mode indicator's marks (ET-070): its own test id outside the `overlay-section-` prefix, the state for the
 * stylesheet's colour and the accessible name with the state in words. The overlay takes no input, so there is no tooltip.
 */
function hardModeMarks(item: OverlayHardModeItem): {'data-testid': string; 'data-state': string; 'aria-label': string} {
  return {'data-testid': item.testId, 'data-state': item.state, 'aria-label': item.name};
}
/**
 * The speed limit road sign (ET-084) in a fixed box per layout and shape (renderer.css), so no value, state or font change
 * resizes it. "SPEED" and "LIMIT" are sign art of the ATS sign beside its number: untranslated, hidden from assistive
 * technology, and left out in the strip's small box. The accessible name is on the item that holds the sign.
 */
function SpeedLimitSign({item, variant}: {item: OverlayItem; variant: 'strip' | 'card' | 'cluster'}) {
  const sign = item.sign!;
  return <span className={`overlay-sign overlay-sign-${variant}`} data-shape={sign.shape} data-state={sign.state} data-digits={sign.digits}>
    {sign.shape === 'rectangle' && variant !== 'strip' && sign.state === 'limit' ? <span className="overlay-sign-words" aria-hidden="true"><span>SPEED</span><span>LIMIT</span></span> : null}
    <strong className="overlay-sign-number" data-testid={item.testId}>{sign.number}</strong>
  </span>;
}
/** The accessible name of the item holding the sign or the HUD's sign line; nothing for any other item. */
function signMarks(item: OverlayItem): {'aria-label'?: string} {
  return item.sign ? {'aria-label': item.sign.name} : {};
}
/** "HM", struck through on a loss: the strip's and the HUD's label of the indicator. */
function HardModeShort({item, className}: {item: OverlayHardModeItem; className: string}) {
  return <span className={`${className} overlay-hm-text${item.struck ? ' overlay-hm-struck' : ''}`}>{item.short}</span>;
}
/** `maxWidth` (strip only) caps each tag at the width the strip reserves for it. */
function Tags({tags, maxWidth}: {tags: OverlayTag[]; maxWidth?: number}) {
  return <>{tags.map(tag => <span key={tag.id} className={`overlay-tag overlay-tag-${tag.id}`} data-testid={tag.testId}
    style={maxWidth === undefined ? undefined : {maxWidth}}><TagIcon id={tag.id} />{tag.text}</span>)}</>;
}

/**
 * 38 px rows (ET-012c): tags, then the groups' items with icons, wrapped whole onto as many rows as the window reserves
 * for the enabled sections. The first item of each later group draws a thin divider before itself, so an item that
 * starts a row keeps its divider. Every item is capped at the maximum width main reserved for it (overlay-strip.ts); a
 * longer value ends in an ellipsis, so every enabled section stays inside the window. The speed limit sign (ET-084) also
 * has that width as its minimum, so its states never move a neighbour.
 */
function Strip({view}: {view: OverlayView}) {
  return <div className="overlay-surface overlay-strip-row">
    <Tags tags={view.tags} maxWidth={STRIP_TAG_MAX_WIDTH_CSS} />
    {view.groups.map((group, index) => <Fragment key={group.id}>
      {group.items.map((item, position) => {
        const hiddenLabel = item.id === 'rest-state' || item.id === 'cargo-damage';
        return <span key={item.id} className={index > 0 && position === 0 ? 'overlay-item overlay-group-start' : 'overlay-item'}
          data-testid={`overlay-section-${item.id}`} aria-label={hiddenLabel ? undefined : item.short} {...urgencyMarks(item, item.short)} {...signMarks(item)}
          style={{maxWidth: STRIP_ITEM_MAX_WIDTH_CSS[item.id], ...(STRIP_FIXED_WIDTH_SECTIONS.has(item.id) ? {minWidth: STRIP_ITEM_MAX_WIDTH_CSS[item.id]} : {})}}>
          {item.sign ? <SpeedLimitSign item={item} variant="strip" /> : <><SectionIcon id={item.id} />{hiddenLabel ? <span className="overlay-visually-hidden">{item.label}</span> : null}<Value item={item} /></>}
        </span>;
      })}
    </Fragment>)}
    <div className="overlay-strip-status" style={{maxWidth: STRIP_STATUS_MAX_WIDTH_CSS}}>
      <span className={view.groups.length ? 'overlay-item overlay-group-start overlay-hard-mode' : 'overlay-item overlay-hard-mode'} {...hardModeMarks(view.hardMode)}>
        <HardModeIcon /><HardModeShort item={view.hardMode} className="overlay-value" /><StatusCue cue={view.hardMode.cue} />
      </span>
      <QualificationIndicator item={view.qualification} layout="strip" />
    </div>
  </div>;
}

/**
 * Header with the game and tags, then one labelled row per section. Every row and the header have a fixed height
 * (ET-012d), and main reserves the window's height for the enabled sections (overlay-rows.ts), so every section stays
 * inside the window; a longer value ends in an ellipsis.
 */
function CardLayout({view}: {view: OverlayView}) {
  const parts = overlayCardParts(view);
  return <div className="overlay-surface overlay-card-body">
    <header className="overlay-card-header"><span className="overlay-source">{view.source}</span><Tags tags={view.tags} /></header>
    {parts.hero.length || parts.sign ? <div className="overlay-card-hero" data-count={parts.hero.length} data-sign={String(parts.sign !== undefined)} data-speed={String(parts.hero.some(item => item.id === 'speed'))} data-testid="overlay-card-hero" style={{height: parts.heroHeight}}>
      {parts.hero.map(item => <div className={`overlay-card-${item.id}`} key={item.id} data-testid={`overlay-section-${item.id}`} aria-label={item.label}><Value item={item} /></div>)}
      {parts.sign ? <div className="overlay-card-speed-limit" data-testid="overlay-section-speed-limit" {...signMarks(parts.sign)}><SpeedLimitSign item={parts.sign} variant="card" /></div> : null}
    </div> : null}
    <dl className="overlay-rows">
      {parts.rows.map(item => <div key={item.id} className="overlay-row" data-testid={`overlay-section-${item.id}`} {...urgencyMarks(item, item.label)}>
        <dt><SectionIcon id={item.id} size={14} />{item.label}</dt><dd><Value item={item} /></dd>
      </div>)}
      <div className="overlay-row overlay-hard-mode" {...hardModeMarks(view.hardMode)}>
        <dt><HardModeIcon size={14} />{view.hardMode.label}</dt><dd><HardModeValue item={view.hardMode} /></dd>
      </div>
      <QualificationIndicator item={view.qualification} layout="card" />
    </dl>
  </div>;
}

/**
 * A round speed gauge with the speed arc on its outer ring (ET-045f), the RPM ring inside it and a gear badge, and the
 * remaining sections in a side panel of fixed-height
 * rows that takes its content height (ET-012d); main reserves the window's height for the panel's rows. The gauge centre
 * (ET-045d) is a three-row grid: the gear above, the speed exactly centred and the RPM below, each capped so that it stays
 * inside the inner ring. The speed limit sign (ET-084) overlaps the gauge's top left corner; without a gauge it stands in a
 * fixed slot in the gauge's place, so it never takes a panel row.
 */
function Cluster({view}: {view: OverlayView}) {
  const gauge = view.gauge, ring = gauge?.rpm?.ring ?? 0, speedRing = gauge?.speed?.speedRing ?? 0;
  const signItem = view.items.find(item => item.sign);
  const sign = signItem ? <div className="overlay-cluster-sign" data-testid="overlay-section-speed-limit" {...signMarks(signItem)}><SpeedLimitSign item={signItem} variant="cluster" /></div> : null;
  return <div className="overlay-cluster-body">
    {!gauge ? sign : null}
    {gauge ? <div className="overlay-gauge">
      <svg className="overlay-ring" viewBox="0 0 120 120" aria-hidden="true" focusable="false">
        {gauge.speed ? <circle className="overlay-ring-track overlay-speed-track" data-testid="overlay-speed-track" cx="60" cy="60" r={SPEED_RING_RADIUS} /> : null}
        {/* ET-045f: the speed arc from 12 o'clock clockwise; its offset eases between updates (renderer.css). None at 0, in
            reverse or without a current speed, so the round cap never paints a dot. */}
        {gauge.speed && speedRing > 0 ? <circle className="overlay-speed-arc" data-testid="overlay-speed-arc" cx="60" cy="60" r={SPEED_RING_RADIUS} transform="rotate(-90 60 60)"
          strokeDasharray={`${SPEED_RING_CIRCUMFERENCE} ${SPEED_RING_CIRCUMFERENCE}`} style={{strokeDashoffset: SPEED_RING_CIRCUMFERENCE * (1 - speedRing)}} /> : null}
        {gauge.rpm ? <circle className="overlay-ring-track overlay-rpm-track" data-testid="overlay-rpm-track" cx="60" cy="60" r={RING_RADIUS} /> : null}
        {/* No arc without a current reading or at 0 rpm: a round line cap would otherwise draw a dot. */}
        {ring > 0 ? <circle className="overlay-ring-value" data-testid="overlay-rpm-arc" cx="60" cy="60" r={RING_RADIUS} transform="rotate(-90 60 60)"
          strokeDasharray={`${ring * RING_CIRCUMFERENCE} ${RING_CIRCUMFERENCE}`} /> : null}
      </svg>
      <div className="overlay-gauge-centre">
        {gauge.speed ? <div className="overlay-gauge-speed" data-testid="overlay-section-speed"><Value item={gauge.speed} /></div> : null}
        {gauge.gear ? <div className="overlay-gauge-gear" data-testid="overlay-section-gear" aria-label={gauge.gear.short}><Value item={gauge.gear} /></div> : null}
        {gauge.rpm ? <div className="overlay-gauge-rpm" data-testid="overlay-section-rpm" aria-label={gauge.rpm.short}><Value item={gauge.rpm} /></div> : null}
      </div>
      {sign}
    </div> : null}
    <div className="overlay-surface overlay-panel">
      <div className="overlay-panel-tags"><span className="overlay-source">{view.source}</span><Tags tags={view.tags} /></div>
      {view.panel.map(item => <div key={item.id} className="overlay-panel-row" data-testid={`overlay-section-${item.id}`} {...urgencyMarks(item, item.short)}>
        <span className="overlay-label"><SectionIcon id={item.id} size={14} />{item.short}</span><Value item={item} />
      </div>)}
      <div className="overlay-panel-row overlay-hard-mode" {...hardModeMarks(view.hardMode)}>
        <span className="overlay-label"><HardModeIcon size={14} />{view.hardMode.label}</span><HardModeValue item={view.hardMode} />
      </div>
      <QualificationIndicator item={view.qualification} layout="cluster" />
    </div>
  </div>;
}

/**
 * Shadowed text lines without a background, each of a fixed height (ET-012d). The tag row's height is reserved even
 * while no tag shows, so a tag that appears never pushes a line out of the window.
 */
function Hud({view}: {view: OverlayView}) {
  return <div className="overlay-hud-lines">
    {view.tags.length ? <div className="overlay-hud-tags"><Tags tags={view.tags} /></div> : null}
    {view.items.map(item => <div key={item.id} className="overlay-hud-line" data-testid={`overlay-section-${item.id}`} {...urgencyMarks(item, item.short)} {...signMarks(item)}>
      {item.sign ? <span className="overlay-sign-glyph" data-shape={item.sign.shape} data-state={item.sign.state} aria-hidden="true" /> : <SectionIcon id={item.id} size={14} />}
      <span className="overlay-label">{item.short}</span><Value item={item} />
    </div>)}
    <div className="overlay-hud-line overlay-hard-mode" {...hardModeMarks(view.hardMode)}>
      <HardModeIcon size={14} /><HardModeShort item={view.hardMode} className="overlay-label" />
      {view.hardMode.hudValue ? <span className="overlay-value-group"><strong className="overlay-value">{view.hardMode.hudValue}</strong></span> : null}
      <StatusCue cue={view.hardMode.cue} />
    </div>
    <QualificationIndicator item={view.qualification} layout="hud" />
  </div>;
}

/** Painted content aligns inside the unchanged native capacity; the diagnostic marker stays outside. */
export function OverlayContent({view}: {view: OverlayView}) {
  return <div className="overlay-content" data-testid="overlay-content" data-anchor-y={view.contentAnchorY}
      style={{'--yu-ov-panel': `rgba(11, 17, 32, ${view.backgroundOpacity / 100})`, top: view.contentAnchorY * 100 + '%', transform: 'translateY(-' + view.contentAnchorY * 100 + '%)'} as React.CSSProperties}>
    {view.layout === 'card' ? <CardLayout view={view} /> : view.layout === 'cluster' ? <Cluster view={view} /> : view.layout === 'hud' ? <Hud view={view} /> : <Strip view={view} />}
    </div>;
}

