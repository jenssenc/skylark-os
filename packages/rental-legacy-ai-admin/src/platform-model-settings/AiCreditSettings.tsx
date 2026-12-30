import { PlatformAiCreditView, TenantAiCreditView } from '@rental-os/ai-native-admin/settings-views';
import { usePlatformModelSettingsRuntime } from './runtime';
import { useAiManagementLocale as useLocale } from '../ai-native/management-locale';
import styles from '../ai-native/AiManagement.module.css';

export function TenantAiCreditSettings({ identity }: { identity: string }) {
  return <TenantAiCreditView identity={identity} ports={usePlatformModelSettingsRuntime()} language={useLocale()} styles={styles} history="text" />;
}

export function PlatformAiCreditSettings({ identity }: { identity: string }) {
  return <PlatformAiCreditView identity={identity} ports={usePlatformModelSettingsRuntime()} language={useLocale()} styles={styles} />;
}
