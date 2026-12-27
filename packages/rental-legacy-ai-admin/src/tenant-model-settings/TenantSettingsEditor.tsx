import { useMemo } from 'react';
import { TenantSettingsView, type TenantSettingsProps } from '@rental-os/ai-native-admin/settings-views';
import { useAiManagementLocale as useLocale } from '../ai-native/management-locale';
import { usePlatformModelRuntime } from '../platform-model-settings/model-runtime';
import { useAiAdminHost } from '../host';
import { createAiModelSettingsApi } from './aiModelSettings';
import { AiServiceSettingsCard } from './AiServiceSettingsCard';
import styles from '../ai-native/AiManagement.module.css';

export function TenantSettingsEditor({ scope = 'workspace', ...props }: TenantSettingsProps) {
  const { t } = useLocale();
  const host = useAiAdminHost();
  const ports = usePlatformModelRuntime();
  const api = useMemo(() => createAiModelSettingsApi(host, scope), [host, scope]);
  return <TenantSettingsView {...props} scope={scope} ports={ports} api={api} t={t} styles={styles}
    renderCard={card => <AiServiceSettingsCard {...card} />} />;
}
