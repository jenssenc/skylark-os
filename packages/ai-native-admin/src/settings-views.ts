/** Shared settings views consume the selected host's live session, locale and CSS module.
 * They never install a host provider or select a tenant or workspace on their own. */
import type { useAiManagementLocale } from './ai-native/management-locale';
import type { usePlatformModelSettingsRuntime } from './platform-model-settings/runtime';

export interface FinanceViewProps {
  identity: string;
  ports: ReturnType<typeof usePlatformModelSettingsRuntime>;
  language: Pick<ReturnType<typeof useAiManagementLocale>, 't' | 'locale'>;
  styles: Readonly<Record<string, string>>;
}

export { PlatformAiCreditView, TenantAiCreditView } from './platform-model-settings/AiCreditSettings';
export { PlatformBudgetView } from './platform-model-settings/PlatformBudgetSettings';
export { PlatformPriceReviewView, type PlatformPriceReviewProps } from './platform-model-settings/PlatformPriceReview';
export { TenantSettingsView, type TenantSettingsProps } from './tenant-model-settings/TenantSettingsEditor';
