import { createAiManagementLocale } from '@rental-os/ai-native-admin/management-locale';
import { taskDisplayEnglish } from './task-display-locale';

export const useAiManagementLocale = createAiManagementLocale({
  ...taskDisplayEnglish,
  '任务已有新进展，请重新审阅原提案。已填写条件和原操作定位保留，原收据仍可核对。': 'The task has changed. Review the original proposal again. Entered conditions and original operation references are retained; original receipts remain readable.',
});
