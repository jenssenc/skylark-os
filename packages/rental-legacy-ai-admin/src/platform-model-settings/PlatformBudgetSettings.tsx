import { PlatformBudgetView } from '@rental-os/ai-native-admin/settings-views';
import { usePlatformModelSettingsRuntime } from './runtime';
import { useAiManagementLocale as useLocale } from '../ai-native/management-locale';
import styles from '../ai-native/AiManagement.module.css';

export function PlatformBudgetSettings({ identity }: { identity: string }) {
  return <PlatformBudgetView identity={identity} ports={usePlatformModelSettingsRuntime()} language={useLocale()} styles={styles} summary="text" />;
}
