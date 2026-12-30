import { PlatformPriceReviewView, type PlatformPriceReviewProps } from '@rental-os/ai-native-admin/settings-views';
import { safeDisplayText } from '../ai-native/safe-display';
import { usePlatformModelSettingsRuntime } from './runtime';
import { useAiManagementLocale as useLocale } from '../ai-native/management-locale';
import styles from '../ai-native/AiManagement.module.css';

export function PlatformPriceReview(props: PlatformPriceReviewProps) {
  const language = useLocale(), { t } = language;
  return <PlatformPriceReviewView {...props} ports={usePlatformModelSettingsRuntime()} language={language} styles={styles}
    renderReceipt={result => <>
      <p>{t('费率引用')}: <code>{result.id}</code></p>
      <p>{t('版本')}: {safeDisplayText(result.priceVersion, 64)}；{t('原配置修订')}: {result.configRevision}</p>
      <p>{t('原有效期')}: {safeDisplayText(result.validFrom, 64)} — {safeDisplayText(result.expiresAt, 64)}</p>
      {result.billing.unit === 'money' ? <>
        <p>{t('币种')}: {result.billing.currency}；{t('每百万输入 / 输出')}: {result.billing.inputPerMillion} / {result.billing.outputPerMillion}</p>
        {result.billing.inputCache && <p>{t('每百万缓存读取 / 写入')}: {result.billing.inputCache.readPerMillion} / {result.billing.inputCache.writePerMillion}</p>}
      </> : <p>{t('输入与输出 Token 原量合计，无金额换算。')}</p>}
    </>} />;
}
