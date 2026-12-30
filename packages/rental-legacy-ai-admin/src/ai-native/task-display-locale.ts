/** Standalone task views do not load the settings or proposal dictionaries. */
import { useLocale } from '@rental-os/platform-admin/locale';

export const taskDisplayEnglish: Readonly<Record<string, string>> = {
  '等待人工确认': 'Needs approval', '待核对': 'Needs review',
  '已登记，尚未执行': 'Registered, not executed',
  '运行中': 'Running',
  '等待补充输入': 'Awaiting additional input',
  '等待外部结果': 'Awaiting external results',
  '部分完成': 'Partly completed',
  '步骤不可用': 'Steps unavailable',
  '暂无步骤': 'No steps available',
  '任务步骤时间线': 'Task step timeline',
  '无法识别／待刷新（待核对）': 'Unrecognized; refresh to verify',
  '工具动作候选（未执行）': 'Proposed tool action (not executed)',
  'AI 生成内容（需核对）': 'AI-generated content (verify before use)',
  '展开剩余文本': 'Expand remaining text',
  '内容超过展示上限，已截断。请通过受权宿主核对完整记录。': 'The content exceeds the display limit and has been truncated. Check the full record through an authorized view.',
};

export function useTaskDisplayLocale() {
  const { locale, t } = useLocale();
  return (text: string) => locale === 'en-US' && Object.hasOwn(taskDisplayEnglish, text) ? taskDisplayEnglish[text] : t(text);
}
