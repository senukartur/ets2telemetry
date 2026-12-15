import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {readFileSync} from 'node:fs';
import {expect,it} from 'vitest';
import {OverlayContent} from '../../apps/desktop/src/overlay-content';
import {overlayView} from '../../apps/desktop/src/overlay-view';
import {staleOverlay} from '../../apps/desktop/src/overlay-sections';
import {qualificationCurrentHardMode,qualificationGuideCue,sanitizeOverlayQualification} from '../../apps/desktop/src/overlay-qualification';
import type {OverlayPresentation} from '../../packages/contracts/src';
import type {QualificationPreview} from '../../packages/contracts/src/qualification';
const base:OverlayPresentation={source:'ETS2',origin:'game',status:'connected',speed:'0',fuel:'0',speedUnit:'km/h',fuelUnit:'L',freshness:'current',layout:'strip',paused:false,sections:[],editing:false,hardMode:{state:'active'}};
it.each(['strip', 'card', 'cluster', 'hud'] as const)('REG-009/016 renders the qualification label and verdict in %s without controls', layout => {
  const label = layout === 'strip' ? 'QL' : 'Qualification';
  for (const language of ['en', 'ru'] as const) for (const [qualification, cue, icon, enName, ruName] of [
    ['pass', 'check', 'lucide-check', 'Provisional result: meets requirements', 'Предварительная оценка: соответствует требованиям'],
    ['fail', 'cross', 'lucide-x', 'Provisional result: does not meet requirements', 'Предварительная оценка: не соответствует требованиям'],
    ['neutral', 'none', null, 'Provisional result: unavailable', 'Предварительная оценка: недоступна']
  ] as const) {
    const html = renderToStaticMarkup(React.createElement(OverlayContent, {view: overlayView({...base, layout, language, qualification})}));
    const indicator = html.slice(html.indexOf('data-testid="overlay-qualification"'));
    expect(html.indexOf('data-testid="overlay-qualification"')).toBeGreaterThan(html.indexOf('data-testid="overlay-hard-mode"'));
    expect(indicator).toContain(`data-state="${qualification}"`);
    expect(indicator).toContain('role="img"');
    expect(indicator).toMatch(new RegExp(`>${label}<`));
    expect(indicator).toContain('lucide-medal');
    expect(indicator).toContain(`data-cue="${cue}"`);
    expect(indicator).toContain(`aria-label="${label}. ${language === 'ru' ? ruName : enName}"`);
    if (icon) expect(indicator).toContain(icon);
    else expect(indicator).not.toMatch(/lucide-(?:check|x)\b/);
    expect(html).not.toMatch(/<(?:button|input)|tabindex=/);
  }
  const withoutCompanion = renderToStaticMarkup(React.createElement(OverlayContent, {view: overlayView({...base, layout})}));
  expect(withoutCompanion).not.toContain('overlay-qualification');
});
it('REG-010/016 retires quiet positive cues and rejects malformed indicators',()=>{
  expect(staleOverlay({...base,qualification:'pass'}).qualification).toBe('neutral');expect(overlayView(base).qualification).toBeUndefined();
  for(const value of [null,{},'accepted',true,1])expect(sanitizeOverlayQualification(value)).toBe('neutral');
});
it('REG-009/016 uses current Hard Mode when its pending audit is the only unresolved requirement',()=>{
  const fixtures=JSON.parse(readFileSync('tests/fixtures/qualification/companion-v1.json','utf8')) as {name:string;value:QualificationPreview}[];
  const preview=fixtures.find(f=>f.name==='fictional-Preview-6')!.value;
  preview.reasons=['hard_mode_not_final'];
  for(const rule of preview.rules){
    rule.result=rule.rule==='hard_mode'?'unknown':'pass';
    rule.reasons=rule.rule==='hard_mode'?['hard_mode_not_final']:['within_limits'];
  }
  expect(qualificationGuideCue(preview,'pass')).toBe('pass');
  expect(qualificationGuideCue(preview,'fail')).toBe('fail');
  expect(qualificationGuideCue(preview,'unknown')).toBe('neutral');
  expect(qualificationCurrentHardMode(preview,'pass')).toBe('pass');
  expect(preview.rules.find(rule=>rule.rule==='hard_mode')?.result).toBe('unknown');
  preview.rules.find(rule=>rule.rule==='distance')!.result='unknown';
  expect(qualificationGuideCue(preview,'pass')).toBe('neutral');
  preview.outcome='fail';preview.rules.find(rule=>rule.rule==='distance')!.result='fail';
  expect(qualificationGuideCue(preview,'pass')).toBe('fail');
});
