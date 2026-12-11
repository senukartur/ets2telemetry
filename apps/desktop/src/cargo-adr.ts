import type {AdrClass, AppLanguage} from '../../../packages/contracts/src';
import {t} from './i18n';

export function cargoAdrClassName(adrClass: AdrClass | `${AdrClass}`, language: AppLanguage): string {
  return t(`cargo.adrClass.${adrClass}`, undefined, language);
}
