import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import type {Available} from '../../packages/contracts/src/protocol-v1';
import {beginUploadFold,advanceUploadFold,finishUploadFold,isUploadPageQuery, isUploadProjection, isUploadProjectionPage, isUploadSummary, mapUploadProjection,
  type UploadConfiguration, type UploadMember, type UploadProjection, type UploadProjectionPage, type UploadSummary} from '../../packages/storage/src/upload-projection';
import {ETS2_A, ETS2_B, job} from '../shared/trip-messages';

const golden = JSON.parse(readFileSync('tests/fixtures/dashboard-upload/continued-summary.json','utf8')) as {expected: UploadSummary};
const root = '70000000-0000-4000-8000-000000000001', child = '70000000-0000-4000-8000-000000000002', db = '50000000-0000-4000-8000-000000000001';
const absent = {available:false,reason:'not-observed'} as const;
/** The golden v1.0 summary with the fields a current projection adds: hardModeResult and the accounting status of a pin without it. */
const goldenSummary = {...golden.expected, snapshot: {...golden.expected.snapshot, hardModeResult: 'not-qualified', accounting: {distance: 'unknown', fuel: 'unknown'}}};
function fixture() {
  const occurrence = {pluginSessionId:ETS2_A,rawTripUuid:root,eventSeq:'1200',type:'job.configured',utcMs:1000};
  const pin: UploadProjection = {requestedTripUuid:root,rootTripUuid:root,readiness:'ready',rootReadiness:'ready',databaseUuid:db,purpose:'history',revision:'5',
    snapshot:`u2:${db}:${child}:80000000-0000-4000-8000-000000000001:${root}:5`,totals:{members:2,configurations:1,intervals:0},bounds:{members:'2',events:'20',gaps:'0',samples:'0',intervals:'0',accountingHead:null},
    facts:{game:'ets2',pluginSessionId:ETS2_A,outcome:'delivered',closeReason:'outcome',recordingCompleteness:'partial',openedBy:'event',checkpointNextEventSeq:null,checkpointUtcMs:null,
      opening:occurrence,outcomeOccurrence:{pluginSessionId:ETS2_B,rawTripUuid:child,eventSeq:'3',type:'job.delivered',utcMs:2000},close:null,
      gameMode:{mode:'unknown',method:'none',confidence:'none',ambiguous:false},job:job({expectedIncome:{available:true,value:{raw:'18446744073709551615',sdkType:'u64',currency:{status:'unknown'}}}}),
      observedDistance:{available:true,value:0,unit:'m'},fuelUsed:{...absent,unit:'L'},deliveredDistance:{available:true,value:151250.5,unit:'m'},cargoDamage:{available:true,value:0.0125,unit:'fraction'},
      revenue:{available:true,value:{raw:'-9223372036854775808',sdkType:'s64',currency:{status:'unknown'}}},penalty:absent,moneyIncomplete:false,clockAnomaly:false,hardModeResult:'not-qualified'}};
  const members: UploadMember[] = [root,child].map((rawTripUuid,index) => ({id:String(index+1),rawTripUuid,pluginSessionId:index?ETS2_B:ETS2_A,game:'ets2',origin:'game',versions:golden.expected.snapshot.context.versions}));
  const pages: UploadProjectionPage[] = [
    {snapshot:pin.snapshot,kind:'members',cursor:null,nextCursor:null,total:2,rows:members},
    {snapshot:pin.snapshot,kind:'configurations',cursor:null,nextCursor:null,total:1,rows:[{id:'2',occurrence:{...occurrence,eventSeq:'1201',type:'trailer.configured'},index:0,idValue:{available:true,value:'curtainsider'},bodyType:absent,chainType:absent}]},
    {snapshot:pin.snapshot,kind:'intervals',cursor:null,nextCursor:null,total:0,rows:[]}
  ];
  return {pin,pages};
}
function mapped(f = fixture()) {const result = mapUploadProjection(f.pin,f.pages); expect(result.status).toBe('projected'); if(result.status!=='projected')throw new Error(result.reason);return result;}

describe('private Dashboard summary projection', () => {
  it('matches independently authored v1.0 source/snapshot, preserves exact SDK money and selected availability', () => {
    const f=fixture();expect(isUploadProjection(f.pin)).toBe(true);
    expect(mapped(f).summary).toEqual(goldenSummary);
    expect(mapped(f).provenance.outcome).toMatchObject({pluginSessionId:ETS2_B,rawTripUuid:child,eventSeq:'3'});
  });
  it.each(['3','1200'])('keeps native final sequence %s in its own session without cross-session ordering', seq => {
    const f=fixture();f.pin.facts.outcomeOccurrence!.eventSeq=seq;const value=mapped(f);
    expect(value.summary.source.pluginSessionId).toBe(ETS2_A);expect(value.summary.snapshot.start.eventSeq).toBe('1200');expect(value.summary.snapshot.end?.eventSeq).toBe(seq);
    expect(value.summary.snapshot.evidence.endObserved).toBe(true);
  });
  it('keeps the qualified continued member on an unknown-outcome close', () => {
    const f=fixture();Object.assign(f.pin.facts,{outcome:'none',closeReason:'different-job',outcomeOccurrence:null,
      close:{pluginSessionId:ETS2_B,rawTripUuid:child,eventSeq:'4',type:'job.configured',utcMs:2000}});
    const value=mapped(f);expect(value.provenance.close).toEqual(f.pin.facts.close);
    expect(value.summary.snapshot.end).toEqual({utcMs:2000,basis:'event',eventSeq:'4'});expect(value.summary.snapshot.evidence.endObserved).toBe(false);
  });
  it.each(['unknown-trip','wrong-member-session','open-close','outcome-member','invalid-type'] as const)('holds malformed close provenance: %s', fault => {
    const f=fixture();f.pin.facts.close={...f.pin.facts.outcomeOccurrence!};
    if(fault==='unknown-trip')f.pin.facts.close.rawTripUuid=db;
    if(fault==='wrong-member-session')Object.assign(f.pin.facts,{outcome:'none',closeReason:'different-job',outcomeOccurrence:null,
      close:{...f.pin.facts.close,rawTripUuid:root}});
    if(fault==='open-close')Object.assign(f.pin.facts,{outcome:'open',closeReason:null,outcomeOccurrence:null});
    if(fault==='outcome-member')Object.assign(f.pin.facts.close,{rawTripUuid:root,pluginSessionId:ETS2_A});
    if(fault==='invalid-type')f.pin.facts.close.type='unrecognized';
    expect(mapUploadProjection(f.pin,f.pages)).toEqual({status:'hold',reason:'evidence-contradictory'});
  });
  it('preserves a restart carrier from a later session that closes an earlier raw member', () => {
    const f=fixture();Object.assign(f.pin.facts,{outcome:'none',closeReason:'restart',outcomeOccurrence:null,
      close:{pluginSessionId:db,rawTripUuid:root,eventSeq:'1',type:'job.configured',utcMs:2000}});
    expect(mapped(f).provenance.close).toEqual(f.pin.facts.close);
  });
  // An interrupted group reports different-job; only the closed member's own restart explains a later-session carrier.
  it.each([['restart',true],['different-job',false],['absent',false]] as const)('accepts a later-session carrier of an interrupted group when the closed member says %s: %s', (member, accepted) => {
    const f=fixture();Object.assign(f.pin.facts,{outcome:'none',closeReason:'different-job',outcomeOccurrence:null,
      close:{pluginSessionId:db,rawTripUuid:root,eventSeq:'1',type:'job.configured',utcMs:2000}});
    if(member!=='absent')f.pin.facts.closedMemberReason=member;
    expect(isUploadProjection(f.pin)).toBe(true);
    let fold=beginUploadFold(f.pin);for(const page of f.pages)fold=advanceUploadFold(f.pin,fold,page,()=>true);
    for(const result of [mapUploadProjection(f.pin,f.pages),finishUploadFold(f.pin,fold)]){
      if(accepted){expect(result.status).toBe('projected');if(result.status==='projected')expect(result.summary.snapshot.closeReason).toBe('different-job');}
      else expect(result).toEqual({status:'hold',reason:'evidence-contradictory'});
    }
  });
  it.each(['configuration-cleared','discontinuity','gap'] as const)('refuses a later-session carrier under the logical reason %s even when the closed member restarted', reason => {
    const f=fixture();Object.assign(f.pin.facts,{outcome:'none',closeReason:reason,outcomeOccurrence:null,closedMemberReason:'restart',
      close:{pluginSessionId:db,rawTripUuid:root,eventSeq:'1',type:'job.configured',utcMs:2000}});
    let fold=beginUploadFold(f.pin);for(const page of f.pages)fold=advanceUploadFold(f.pin,fold,page,()=>true);
    for(const result of [mapUploadProjection(f.pin,f.pages),finishUploadFold(f.pin,fold)])expect(result).toEqual({status:'hold',reason:'evidence-contradictory'});
  });
  it('refuses a pin whose closed member reason is not a close reason', () => {
    const f=fixture();(f.pin.facts as unknown as Record<string, unknown>).closedMemberReason='crash';expect(isUploadProjection(f.pin)).toBe(false);
    f.pin.facts.closedMemberReason=null;expect(isUploadProjection(f.pin)).toBe(true);
  });
  it('keeps a checkpoint start unobserved despite a later observed member and supports cancellation', () => {
    const f=fixture();Object.assign(f.pin.facts,{openedBy:'checkpoint',opening:null,checkpointNextEventSeq:'1200',checkpointUtcMs:900,outcome:'cancelled',penalty:{available:true,value:{raw:'0',sdkType:'s64',currency:{status:'unknown'}}}});
    f.pin.facts.outcomeOccurrence!.type='job.cancelled';const s=mapped(f).summary.snapshot;
    expect(s.start).toEqual({utcMs:900,basis:'checkpoint',eventSeq:null});expect(s.evidence.startObserved).toBe(false);expect(s.openedEventSeq).toBeNull();expect(s.penalty).toMatchObject({available:true,value:{raw:'0'}});
  });
  it.each(['synthetic','replay'] as const)('excludes %s without relabeling its evidence', purpose => {
    const f=fixture();f.pin.purpose=purpose;expect(mapUploadProjection(f.pin,f.pages)).toEqual({status:'hold',reason:'source-ineligible'});
  });
  it('holds identity-pending roots and incomplete/mixed pages', () => {
    const f=fixture();f.pin.readiness=f.pin.rootReadiness='identity-pending';expect(mapUploadProjection(f.pin,f.pages)).toEqual({status:'hold',reason:'identity-pending'});
    f.pin.readiness=f.pin.rootReadiness='ready';expect(mapUploadProjection(f.pin,f.pages.slice(0,2))).toEqual({status:'hold',reason:'evidence-incomplete'});
    f.pages[0].snapshot=f.pin.snapshot.replace(/:5$/,':6');expect(mapUploadProjection(f.pin,f.pages)).toEqual({status:'hold',reason:'evidence-incomplete'});
  });
  it('pools repeated historical trailers into one slot and adds no reason for intervals, without exposing private rows', () => {
    const f=fixture();f.pin.totals.configurations=11;f.pin.totals.intervals=51;f.pin.snapshot=`u2:${db}:${child}:80000000-0000-4000-8000-000000000001:${root}:5`;
    const config=f.pages[1].rows[0];f.pages[1].rows=Array.from({length:11},(_,i)=>({...config,id:String(i+1)}));f.pages[1].total=11;
    f.pages[2].rows=Array.from({length:51},(_,i)=>({id:String(i+1),rawTripUuid:root,pluginSessionId:ETS2_A,kind:'event-loss'}));f.pages[2].total=51;
    for(const page of f.pages)page.snapshot=f.pin.snapshot;
    const value=mapped(f);
    // Eleven records of slot 0 without a body type are one item, and the lead body type is still unknown.
    expect(value.summary.snapshot.trailers).toEqual({complete:false,items:[{index:0,id:{available:true,value:'curtainsider'},bodyType:absent,chainType:absent}]});
    expect(value.summary.snapshot.evidence.reasons).toEqual(['trailer-context-unavailable']);
    const wire=JSON.stringify(value.summary);for(const key of ['rawTripUuid','proof','profile','samples','position','occurrence','revision','accountingHead'])expect(wire).not.toContain(`"${key}"`);
  });
  it('preserves native terminal money despite aggregate uncertainty and keeps anomalous UTC unknown', () => {
    const f=fixture();f.pin.facts.moneyIncomplete=true;f.pin.facts.opening!.utcMs=3000;const s=mapped(f).summary.snapshot;
    expect(s.observedDistance).toEqual({available:true,value:0,unit:'m'});expect(s.revenue).toEqual(f.pin.facts.revenue);expect(s.penalty).toEqual(absent);
    expect(s.evidence).toMatchObject({startObserved:false,endObserved:false,clockAnomaly:true});expect(s.evidence.reasons).toContain('accounting-unavailable');
    f.pin.facts.opening!.utcMs=Number.MAX_SAFE_INTEGER;expect(mapped(f).summary.snapshot.start).toEqual({utcMs:null,basis:'unknown',eventSeq:null});
  });
  it.each(['0','-9223372036854775808','9223372036854775807'])('preserves exact native cancellation penalty %s with uncertain aggregate accounting', raw => {
    const f=fixture();Object.assign(f.pin.facts,{outcome:'cancelled',revenue:absent,moneyIncomplete:true,
      penalty:{available:true,value:{raw,sdkType:'s64',currency:{status:'unknown'}}}});
    f.pin.facts.outcomeOccurrence!.type='job.cancelled';const s=mapped(f).summary.snapshot;
    expect(s.penalty).toEqual(f.pin.facts.penalty);expect(s.revenue).toEqual(absent);expect(s.evidence.reasons).toContain('accounting-unavailable');
  });
  it.each(['oversized','negative','money','mode','private-field'] as const)('holds contradictory or unrepresentable evidence: %s', fault => {
    const f=fixture();if(fault==='oversized')f.pin.facts.job.cargo={available:true,value:'я'.repeat(129)};
    if(fault==='negative')f.pin.facts.observedDistance={available:true,value:-1,unit:'m'};
    if(fault==='money')f.pin.facts.revenue={available:true,value:{raw:'9223372036854775808',sdkType:'s64',currency:{status:'unknown'}}};
    if(fault==='mode')f.pin.facts.gameMode={mode:'unknown',method:'module-scan',confidence:'weak',ambiguous:false};
    if(fault==='private-field')Object.assign(f.pin.facts.job,{proof:'private'});
    expect(mapUploadProjection(f.pin,f.pages).status).toBe('hold');
  });
  it('strictly binds page kind, revision, database and position and rejects malformed success rows', () => {
    const f=fixture(),query={snapshot:f.pin.snapshot,kind:'members' as const,limit:1};
    expect(isUploadPageQuery(query)).toBe(true);
    for(const bad of [{...query,limit:101},{...query,limit:0},{...query,cursor:`${query.snapshot}:intervals:1`},{...query,cursor:`${query.snapshot}:members:01`},
      {...query,snapshot:query.snapshot.slice(0,query.snapshot.lastIndexOf(':'))},{...query,snapshot:`${query.snapshot.slice(0,-1)}A`},{...query,extra:true}])expect(isUploadPageQuery(bad)).toBe(false);
    expect(isUploadProjectionPage(f.pages[0],query)).toBe(false);
    const page={...f.pages[0],rows:f.pages[0].rows.slice(0,1),nextCursor:`${query.snapshot}:members:1`};expect(isUploadProjectionPage(page,query)).toBe(true);
    expect(isUploadProjectionPage({...page,rows:[{...page.rows[0],extra:true}]},query)).toBe(false);
  });
});

it('REG-004/009 folds independently expected pages with constant state and refuses missing/out-of-order pages',()=>{
  const f=fixture();let fold=beginUploadFold(f.pin);
  expect(finishUploadFold(f.pin,fold)).toEqual({status:'hold',reason:'evidence-incomplete'});
  expect(advanceUploadFold(f.pin,fold,f.pages[1],()=>true).invalid).toBe('evidence-incomplete');
  for(const page of f.pages)fold=advanceUploadFold(f.pin,fold,page,(trip,session)=>trip===root&&session===ETS2_A);
  expect(finishUploadFold(f.pin,fold)).toEqual({status:'projected',summary:goldenSummary,provenance:mapped(f).provenance});
  const many=fixture();many.pin.totals.members=10_001;many.pages[0].total=10_001;fold=beginUploadFold(many.pin);
  for(let offset=0;offset<10_001;offset+=100){const rows=Array.from({length:Math.min(100,10_001-offset)},(_,i)=>({...many.pages[0].rows[0],id:String(offset+i+1)}));const end=offset+rows.length;
    fold=advanceUploadFold(many.pin,fold,{...many.pages[0],cursor:offset?`${many.pin.snapshot}:members:${offset}`:null,nextCursor:end<10_001?`${many.pin.snapshot}:members:${end}`:null,rows},()=>true);
    expect(JSON.stringify(fold).length).toBeLessThan(2500);expect(fold.items.length).toBeLessThanOrEqual(10);
  }
  expect(fold.counts.members).toBe(10_001);expect(fold.kind).toBe(1);
});


describe('pooled trailers and stored whole-trip rule context',()=>{
  const known=(value:string)=>({available:true,value} as const);
  /** One copied configuration row. Its ID is the event row ID, so a higher ID is the later record. */
  const config=(id:string,index:number,trailerId:Available<string>,bodyType:Available<string>,session=ETS2_A):UploadConfiguration=>({id,
    occurrence:{pluginSessionId:session,rawTripUuid:session===ETS2_A?root:child,eventSeq:id,type:'trailer.configured',utcMs:1000},index,idValue:trailerId,bodyType,chainType:absent});
  function recorded(...rows:UploadConfiguration[]){
    const f=fixture();f.pages[1].rows=rows;f.pages[1].total=f.pin.totals.configurations=rows.length;return f;
  }
  function folded(f:ReturnType<typeof fixture>){
    let fold=beginUploadFold(f.pin);for(const page of f.pages)fold=advanceUploadFold(f.pin,fold,page,()=>true);
    return finishUploadFold(f.pin,fold);
  }
  const leadItem={index:0,id:known('trailer-a'),bodyType:known('curtainsider'),chainType:absent};
  // The rear slot is recorded first, so the items show the slot order, not the record order.
  const complete=(coupling=false)=>recorded(...(coupling?[config('2',1,absent,absent)]:[]),config('3',0,known('trailer-a'),known('curtainsider')));
  it.each([false,true])('reports a lead trailer with a body type as complete, in slot order, when a rear slot has no ID (coupling %s)',coupling=>{
    const f=complete(coupling);f.pin.facts.moneyIncomplete=false;f.pin.facts.clockAnomaly=true;f.pin.facts.gameMode.ambiguous=true;
    f.pin.facts.job.cargoMass={available:true,value:0,unit:'kg'};
    const summary=mapped(f).summary.snapshot;
    expect(summary.trailers).toEqual({complete:true,items:coupling?[leadItem,{index:1,id:absent,bodyType:absent,chainType:absent}]:[leadItem]});
    // The freeze boundary accepts the same shape: only the lead body type is required of complete trailers.
    expect(isUploadSummary(mapped(f).summary,2)).toBe(true);
    expect(summary.evidence).toMatchObject({ruleContextComplete:true,reasons:[],clockAnomaly:true});
    expect(summary.gameMode.ambiguous).toBe(true);expect(summary.cargoDamage).toEqual(f.pin.facts.cargoDamage);
    expect(folded(f)).toEqual(mapUploadProjection(f.pin,f.pages));
  });
  it('keeps one item for a slot that two member sessions recorded, and the later record wins',()=>{
    const first=config('2',0,known('trailer-a'),known('curtainsider')),second=config('5',0,known('trailer-b'),known('lowbed'),ETS2_B);
    const f=recorded(first,second),[members,configurations,intervals]=f.pages,cursor=`${f.pin.snapshot}:configurations:2`;
    // Two pages, as two durable fold turns read them.
    f.pages=[members,{...configurations,rows:[first],nextCursor:cursor},{...configurations,cursor,rows:[second]},intervals];
    const summary=mapped(f).summary.snapshot;
    expect(summary.trailers).toEqual({complete:true,items:[{index:0,id:known('trailer-b'),bodyType:known('lowbed'),chainType:absent}]});
    expect(summary.evidence).toMatchObject({ruleContextComplete:true,reasons:[]});
    expect(folded(f)).toEqual(mapUploadProjection(f.pin,f.pages));
  });
  it('keeps the lead body type one member session recorded when a later record of the slot has none',()=>{
    const f=recorded(config('2',0,known('trailer-a'),known('curtainsider')),config('5',0,known('trailer-a'),absent,ETS2_B)),summary=mapped(f).summary.snapshot;
    expect(summary.trailers).toEqual({complete:true,items:[leadItem]});
    expect(summary.evidence).toMatchObject({ruleContextComplete:true,reasons:[]});
    expect(folded(f)).toEqual(mapUploadProjection(f.pin,f.pages));
  });
  it('accepts complete trailers with a gap between slot indexes at the freeze boundary',()=>{
    const f=recorded(config('2',0,known('trailer-a'),known('curtainsider')),config('3',2,absent,absent)),mapping=mapped(f);
    expect(mapping.summary.snapshot.trailers).toEqual({complete:true,items:[leadItem,{index:2,id:absent,bodyType:absent,chainType:absent}]});
    expect(isUploadSummary(mapping.summary,2)).toBe(true);
  });
  it('reports no trailer and the fixed reason when no configuration is linked',()=>{
    const f=recorded(),summary=mapped(f).summary.snapshot;
    expect(summary.trailers).toEqual({complete:false,items:[]});
    expect(summary.evidence).toMatchObject({ruleContextComplete:false,reasons:['trailer-context-unavailable']});
    expect(folded(f)).toEqual(mapUploadProjection(f.pin,f.pages));
  });
  it.each([
    ['a blank lead body type',config('2',0,known('trailer-a'),known('  ')),{index:0,id:known('trailer-a'),bodyType:known('  '),chainType:absent}],
    ['a body type only on a rear slot',config('2',1,known('trailer-b'),known('curtainsider')),{index:1,id:known('trailer-b'),bodyType:known('curtainsider'),chainType:absent}]
  ] as const)('keeps the recorded item but stays incomplete with %s',(_name,row,item)=>{
    const f=recorded(row),summary=mapped(f).summary.snapshot;
    expect(summary.trailers).toEqual({complete:false,items:[item]});
    expect(summary.evidence).toMatchObject({ruleContextComplete:false,reasons:['trailer-context-unavailable']});
    expect(folded(f)).toEqual(mapUploadProjection(f.pin,f.pages));
  });
  it('accepts a pin that still carries a retired ruleContext and ignores it',()=>{
    const f=complete(),legacy={version:2,status:'unproven',items:[],recordingLoss:true};
    Object.assign(f.pin,{ruleContext:legacy});
    expect(isUploadProjection(f.pin)).toBe(true);
    const summary=mapped(f).summary.snapshot;
    expect(summary.trailers).toEqual({complete:true,items:[leadItem]});
    expect(summary.evidence).toMatchObject({ruleContextComplete:true,reasons:[]});
    expect(folded(f)).toEqual(mapUploadProjection(f.pin,f.pages));
  });
  it.each([false,true])('retains accounting uncertainty independently of complete trailers and exact native amounts (%s)',moneyIncomplete=>{
    const f=complete(true);f.pin.facts.moneyIncomplete=moneyIncomplete;
    f.pin.facts.penalty={available:true,value:{raw:'0',sdkType:'s64',currency:{status:'unknown'}}};
    f.pin.facts.fuelUsed={available:true,value:12,unit:'L'};
    const summary=mapped(f).summary.snapshot;
    expect(summary.trailers.complete).toBe(true);expect(summary.trailers.items).toHaveLength(2);
    expect(summary.evidence).toMatchObject({ruleContextComplete:!moneyIncomplete,reasons:moneyIncomplete?['accounting-unavailable']:[]});
    expect(summary.revenue).toEqual({available:true,value:{raw:'-9223372036854775808',sdkType:'s64',currency:{status:'unknown'}}});
    expect(summary.penalty).toEqual({available:true,value:{raw:'0',sdkType:'s64',currency:{status:'unknown'}}});
    expect(summary.expectedIncome).toEqual({available:true,value:{raw:'18446744073709551615',sdkType:'u64',currency:{status:'unknown'}}});
    expect(summary.observedDistance).toEqual({available:true,value:0,unit:'m'});expect(summary.fuelUsed).toEqual({available:true,value:12,unit:'L'});
    expect(folded(f)).toEqual(mapUploadProjection(f.pin,f.pages));
  });
  it.each(['sourceCityId','destinationCityId','cargoId','cargoMass'] as const)('requires stored %s while leaving catalog and ADR resolution to Dashboard',key=>{
    const f=complete();Object.assign(f.pin.facts.job,{[key]:key==='cargoMass'?{...absent,unit:'kg'}:absent});
    expect(mapped(f).summary.snapshot.evidence.ruleContextComplete).toBe(false);
    expect(mapped(f).summary.snapshot.evidence.reasons).toEqual([key==='cargoMass'?'cargo-mass-unavailable':'job-context-unavailable']);
  });

  it('validates hardModeResult and accounting in summary snapshot according to minor contract version', () => {
    const f = fixture();f.pin.facts.accounting = {distance: 'complete', fuel: 'partial'};
    const result = mapped(f);
    expect(result.summary.snapshot.hardModeResult).toBe('not-qualified');
    expect(result.summary.snapshot.accounting).toEqual({distance: 'complete', fuel: 'partial'});
    // Minor 2 requires both fields; minors 0 and 1 forbid accounting.
    expect([0, 1, 2].map(minor => isUploadSummary(result.summary, minor))).toEqual([false, false, true]);
    // The minor 1 shape: hardModeResult without accounting.
    const minor1Summary = structuredClone(result.summary);
    delete minor1Summary.snapshot.accounting;
    expect([0, 1, 2].map(minor => isUploadSummary(minor1Summary, minor))).toEqual([false, true, false]);
    // The minor 0 shape: neither field.
    const minor0Summary = structuredClone(minor1Summary);
    delete minor0Summary.snapshot.hardModeResult;
    expect([0, 1, 2].map(minor => isUploadSummary(minor0Summary, minor))).toEqual([true, false, false]);
    // Accounting without hardModeResult is no version's shape.
    const noHardMode = structuredClone(result.summary);
    delete noHardMode.snapshot.hardModeResult;
    expect([0, 1, 2].map(minor => isUploadSummary(noHardMode, minor))).toEqual([false, false, false]);
  });
  it.each([
    ['an unavailable status', {distance: 'unavailable', fuel: 'complete'}],
    ['a missing quantity', {distance: 'complete'}],
    ['an extra key', {distance: 'complete', fuel: 'complete', engine: 1}],
    ['null', null]
  ])('rejects a v1.2 accounting status with %s', (_name, accounting) => {
    const f = fixture();f.pin.facts.accounting = {distance: 'complete', fuel: 'complete'};
    const summary = structuredClone(mapped(f).summary);
    Object.assign(summary.snapshot, {accounting});
    expect(isUploadSummary(summary, 2)).toBe(false);
  });
  it.each([
    [{distance: 'complete', fuel: 'complete'}], [{distance: 'partial', fuel: 'complete'}], [{distance: 'complete', fuel: 'partial'}], [{distance: 'unknown', fuel: 'unknown'}]
  ] as const)('copies the stored accounting status %j into the summary through the map and the fold', accounting => {
    const f = fixture();f.pin.facts.accounting = {...accounting};
    expect(isUploadProjection(f.pin)).toBe(true);
    expect(mapped(f).summary).toEqual({...goldenSummary, snapshot: {...goldenSummary.snapshot, accounting}});
    let fold = beginUploadFold(f.pin);for (const page of f.pages) fold = advanceUploadFold(f.pin, fold, page, () => true);
    expect(finishUploadFold(f.pin, fold)).toEqual(mapUploadProjection(f.pin, f.pages));
  });
  it('maps a pin prepared before the accounting status to unknown through the map and the fold', () => {
    const f = fixture();
    expect(Object.hasOwn(f.pin.facts, 'accounting')).toBe(false);
    const stored = JSON.parse(JSON.stringify(f.pin)) as UploadProjection;
    expect(isUploadProjection(stored)).toBe(true);
    expect(mapUploadProjection(stored, f.pages)).toMatchObject({status: 'projected', summary: {snapshot: {accounting: {distance: 'unknown', fuel: 'unknown'}}}});
    let fold = beginUploadFold(stored);for (const page of f.pages) fold = advanceUploadFold(stored, fold, page, () => true);
    expect(finishUploadFold(stored, fold)).toMatchObject({status: 'projected', summary: {snapshot: {accounting: {distance: 'unknown', fuel: 'unknown'}}}});
  });
  it.each([
    [{distance: 'unavailable', fuel: 'complete'}], [{distance: 'complete'}], [{distance: 'complete', fuel: 'complete', extra: true}], [null], ['complete']
  ])('rejects a pin whose stored accounting status is %j', accounting => {
    const f = fixture();Object.assign(f.pin.facts, {accounting});
    expect(isUploadProjection(f.pin)).toBe(false);
    expect(mapUploadProjection(f.pin, f.pages)).toEqual({status: 'hold', reason: 'evidence-contradictory'});
  });

  it('projects qualified hard mode result when trip qualifies', () => {
    const f = fixture();
    f.pin.facts.hardModeResult = 'qualified';
    const result = mapped(f);
    expect(result.summary.snapshot.hardModeResult).toBe('qualified');
  });
});
