import type {AppLanguage} from '../../../../packages/contracts/src';
import type {QualificationWire} from '../../../../packages/contracts/src/qualification';
import {cargoAdrClassName} from '../i18n';
export const qualificationCopy={
  en:{currentSettings:{pass:'Current settings pass',fail:'Current settings fail'},title:'My qualification',current:'Current level',next:'Next level',trips:'Credited trips',distance:'Credited actual distance',remaining:'Remaining',conditions:'Next-level conditions',both:'Every configured condition must be met.',terminal:'Highest configured level reached',unset:'No condition configured',requirements:'Trip requirements',noJob:'No active job. Requirements are shown without a compliance verdict.',previewUnavailable:'Preliminary trip assessment unavailable.',provisional:'Trip requirements are checked at the start, when you attach or change the lead trailer, and when play resumes. Hard Mode reflects current settings. Final assessment follows upload.',notAcceptance:'Qualification compliance, company acceptance, credited progress and promotion are separate server decisions.',updated:'Last updated',refresh:'Refresh',stale:'Saved snapshot · stale',unknown:'Unknown',pass:'Pass',fail:'Does not meet requirements',any:'Unrestricted',required:'Required',notRequired:'Not required',unavailable:'Unavailable',mass:'Cargo mass',actual:'Actual distance',trailers:'Trailer types',adr:'ADR',hardMode:'Hard Mode',observed:'Observed',limits:'Required',awaiting:'Awaiting server assessment',previous:'Previous assessment',historical:'Historical snapshot unavailable',assessed:'Assessed level',decided:'Assessment time',exempt:'Server-confirmed event attendance exempts all five requirements.',catalog:'Trailer labels are from the current catalog',company:'Company decision',credit:'Credited contribution',yes:'Yes',no:'No',forbidden:'Forbidden',disconnected:'Connect and confirm a Dashboard account to view qualification.',loading:'Loading qualification…',offline:'The Dashboard is unavailable. Saved data stays available.',unsupported:'This Dashboard does not support qualification.',disabled:'Qualification is disabled by the Dashboard.',permission:'Create or reissue a token with companion own-read, preview and results rights, then reconnect.',missing:'No qualification assignment',within_limits:'Within limits',unrestricted:'Unrestricted',limit_mismatch:'Proven mismatch',fact_unavailable:'Evidence or catalog classification unavailable',below_minimum_growing:'Distance is still growing',hard_mode_not_final:'Hard Mode audit is not final',unsupported_distance:'Whole-trip actual distance is not supported',event_attendance_exemption:'Server-confirmed event exemption',accepted:'Accepted',rejected:'Rejected',pending_review:'Pending review',unassessed:'Unassessed'},
  ru:{currentSettings:{pass:'Текущие настройки соответствуют',fail:'Текущие настройки не соответствуют'},title:'Моя квалификация',current:'Текущий уровень',next:'Следующий уровень',trips:'Зачтённые рейсы',distance:'Зачтённая фактическая дистанция',remaining:'Осталось',conditions:'Условия следующего уровня',both:'Нужно выполнить каждое настроенное условие.',terminal:'Достигнут последний настроенный уровень',unset:'Условие не задано',requirements:'Требования к рейсу',noJob:'Нет активного задания. Показаны требования без оценки соответствия.',previewUnavailable:'Предварительная оценка рейса недоступна.',provisional:'Требования проверяются в начале рейса, при подцеплении или смене первого прицепа и при выходе из паузы. Hard Mode отражает текущие настройки. Итоговая оценка появится после загрузки рейса.',notAcceptance:'Соответствие требованиям, принятие компанией, зачёт прогресса и повышение — отдельные решения сервера.',updated:'Обновлено',refresh:'Обновить',stale:'Сохранённый снимок · устарел',unknown:'Неизвестно',pass:'Соответствует',fail:'Не соответствует требованиям',any:'Без ограничений',required:'Обязателен',notRequired:'Не обязателен',unavailable:'Недоступно',mass:'Масса груза',actual:'Фактическая дистанция',trailers:'Типы прицепов',adr:'ADR',hardMode:'Hard Mode',observed:'Наблюдаемое',limits:'Требуется',awaiting:'Ожидается оценка сервера',previous:'Предыдущая оценка',historical:'Исторический снимок недоступен',assessed:'Уровень при оценке',decided:'Время оценки',exempt:'Подтверждённое сервером участие в событии освобождает от всех пяти требований.',catalog:'Названия прицепов из текущего каталога',company:'Решение компании',credit:'Зачёт в прогресс',yes:'Да',no:'Нет',forbidden:'Запрещён',disconnected:'Подключите и подтвердите аккаунт Dashboard, чтобы увидеть квалификацию.',loading:'Загрузка квалификации…',offline:'Dashboard недоступен. Сохранённые данные остаются доступны.',unsupported:'Этот Dashboard не поддерживает квалификацию.',disabled:'Квалификация отключена на Dashboard.',permission:'Создайте или перевыпустите токен с доступом к своей квалификации, предварительной проверке и результатам, затем подключитесь снова.',missing:'Уровень квалификации не назначен',within_limits:'В пределах требований',unrestricted:'Без ограничений',limit_mismatch:'Подтверждённое несоответствие',fact_unavailable:'Доказательства или классификация каталога недоступны',below_minimum_growing:'Дистанция ещё растёт',hard_mode_not_final:'Аудит Hard Mode ещё не завершён',unsupported_distance:'Фактическая дистанция всего рейса не подтверждена',event_attendance_exemption:'Подтверждённое сервером исключение события',accepted:'Принят',rejected:'Отклонён',pending_review:'На проверке',unassessed:'Не оценён'}
} as const;
export function qualificationNumber(value:string|number,language:AppLanguage):string {const [whole,fraction]=String(value).split('.');return whole.replace(/\B(?=(\d{3})+(?!\d))/g,language==='ru'?' ':',')+(fraction?(language==='ru'?',':'.')+fraction:'');}
/** Exact decimal shift for display; server metre values remain unchanged for correlation and lease guards. */
export function qualificationKilometres(value:string|number):string {
  const [whole,fraction='']=String(value).split('.'),padded=whole.padStart(4,'0');
  const km=padded.slice(0,-3).replace(/^0+(?=\d)/,''),remainder=(padded.slice(-3)+fraction).replace(/0+$/,'');return km+(remainder?'.'+remainder:'');
}
function roundedKilometres(metres: string): bigint {
  // Half a kilometre is exactly 500 metres, so sub-metre digits do not affect rounding.
  const [wholeMetres] = metres.split('.', 1);
  return (BigInt(wholeMetres) + 500n) / 1000n;
}
export function qualificationDistanceProgress(credited: string, required: string | null, remaining: string | null, language: AppLanguage) {
  const creditedKm = roundedKilometres(credited);
  const requiredKm = required === null ? null : roundedKilometres(required);
  const format = (km: bigint) => qualificationNumber(km.toString(), language);
  let remainingText = remaining;
  if (remaining !== null && remaining !== '0') {
    const remainingKm = requiredKm === null ? roundedKilometres(remaining) : requiredKm - creditedKm;
    remainingText = remainingKm > 0n ? format(remainingKm) : '< 1';
  }
  return {credited: format(creditedKm), required: requiredKm === null ? null : format(requiredKm), remaining: remainingText};
}
export interface QualificationRuleRow {id:QualificationWire['Rule']['rule'];label:string;limit:string;observed:string|null;result:'pass'|'fail'|'unknown'|null;reasons:string[]}
function roundedTenths(value: string): string {
  const [whole, fraction = ''] = value.split('.');
  // The wire quantities are nonnegative decimals. Round without losing digits through Number conversion.
  const hundredths = BigInt(whole + fraction.padEnd(2, '0').slice(0, 2));
  const tenths = (hundredths + 5n) / 10n;
  const digit = tenths % 10n;
  return digit === 0n ? String(tenths / 10n) : `${tenths / 10n}.${digit}`;
}

export function qualificationRuleRows(limits: QualificationWire['Limits'], rules: QualificationWire['Rule'][] | null,
  display: QualificationWire['TrailerDisplay'][], language: AppLanguage,
  {currentHardMode, roundObservedToTenths = false}: {currentHardMode?: 'pass' | 'fail'; roundObservedToTenths?: boolean} = {}
): QualificationRuleRow[] {
  const c = qualificationCopy[language], kg = language === 'ru' ? 'кг' : 'kg', km = language === 'ru' ? 'км' : 'km';
  const number = (value: string) => qualificationNumber(value, language);
  const observedNumber = (value: string) => number(roundObservedToTenths ? roundedTenths(value) : value);
  const range=(min:string|null,max:string|null,unit:string,convert:(value:string)=>string=(value)=>value)=>min===null&&max===null?c.any:min===null?`≤ ${number(convert(max!))} ${unit}`:max===null?`≥ ${number(convert(min))} ${unit}`:`${number(convert(min))}–${number(convert(max))} ${unit}`;
  const trailer=(ids:string[])=>ids.map(id=>{const item=display.find(row=>row.id===id);return (language==='ru'?item?.nameRu:item?.nameEn)??item?.nameEn??item?.code??c.unavailable;}).join(', ')||c.unavailable;
  const adrLimit = limits.adr.mode === 'any' ? c.any : limits.adr.mode === 'forbidden' ? c.forbidden
    : limits.adr.classes.map(adrClass => cargoAdrClassName(adrClass, language)).join(', ');
  const definitions=[['cargo_mass',c.mass,range(limits.massMinKg,limits.massMaxKg,kg)],['distance',c.actual,range(limits.distanceMinM,limits.distanceMaxM,km,qualificationKilometres)],['trailer_types',c.trailers,limits.trailers.mode==='any'?c.any:trailer(limits.trailers.typeIds)],['adr',c.adr,adrLimit],['hard_mode',c.hardMode,limits.hardModeRequired?c.required:c.notRequired]] as const;
  return definitions.map(([id,label,limit])=>{
    if(id==='hard_mode'&&currentHardMode)return {id,label,limit,observed:c.currentSettings[currentHardMode],result:currentHardMode,reasons:[]};
    const rule=rules?.find(row=>row.rule===id);let observed:string|null=null;
    if(rule?.rule==='cargo_mass')observed=rule.observedKg===null?c.unknown:observedNumber(rule.observedKg)+' '+kg;
    if(rule?.rule==='distance')observed=rule.observedM===null?c.unknown:observedNumber(qualificationKilometres(rule.observedM))+' '+km;
    if(rule?.rule==='trailer_types')observed=trailer(rule.observedIds);
    if(rule?.rule==='adr')observed=rule.observed===null?c.unknown:rule.observed==='none'?c.no:cargoAdrClassName(rule.observed, language);
    if(rule?.rule==='hard_mode')observed=rule.observed==='qualified'?c.yes:rule.observed==='not-qualified'?c.no:c.unknown;
    return {id,label,limit,observed,result:rule?.result??null,reasons:rule?.reasons.map(reason=>c[reason])??[]};
  });
}
