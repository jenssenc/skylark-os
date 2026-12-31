/** 首次绑定和已有参数的修改分别使用原绑定服务和 Core 自己的修订/收据合同。 */
import type { ReactNode } from "react";
import { useLocale } from "../app/locale";
import { QueryState } from "../components/QueryState";
import { SettingsWorkspace } from "../components/settings/SettingsWorkspace";
import { Alert, FormSection } from "../components/ui";
import { CoreFormArchetype, type CoreFormArchetypeProps, type CoreFormSource } from "./CoreFormArchetype";
import { CorePage, useCorePageHost, type CoreAdminPageAction } from "./CorePage";
import { useCoreBinding } from "./useCoreBinding";

type Initialization = { mode: "initialize"; title: string; description: string; configuration?: unknown };
type Editor<Values extends object> = CoreFormArchetypeProps<Values>;
export type CoreSettingsArchetypeProps<Values extends object> = Initialization | (
  Omit<Editor<Values>, "source" | "steps" | "overlay" | "children"> & Required<Pick<Editor<Values>, "compare" | "reload">> & {
    mode: "edit";
    source: CoreFormSource<Values> & { revision: string | number };
    groups: readonly { key: string; title: string; description?: string; fields: ReactNode }[];
  }
);

export function CoreSettingsArchetype<Values extends object>(props: CoreSettingsArchetypeProps<Values>) {
  const host = useCorePageHost(), { t } = useLocale();
  if (props.mode === "initialize") return host.page.definition.purpose === "configuration"
    ? <Initialize {...props} /> : <Alert type="warning" title={t("当前操作不可用")} />;
  const { groups, source } = props;
  if (!groups.length || source.revision == null) return <Alert type="warning" title={t("当前操作不可用")} />;
  return <CoreFormArchetype {...props}>
    <SettingsWorkspace sections={groups.map(({ key, title, description, fields }) => ({ key, label: title,
      content: <FormSection title={title} description={description}>{fields}</FormSection> }))} />
  </CoreFormArchetype>;
}

function Initialize({ title, description, configuration }: Initialization) {
  const host = useCorePageHost(), { locale, t } = useLocale(), en = locale === "en-US";
  const setup = useCoreBinding(host.page.coreId, host.container ?? host.binding?.container);
  const actions: CoreAdminPageAction<never>[] = [];
  if (setup.canManage && setup.original) actions.push({ id: "receipt", kind: "command", label: t("核对原操作"),
    emphasis: "primary", pending: setup.busy, execute: setup.reconcile });
  else if (setup.canInitialize && !setup.loading && !setup.error && !setup.binding && !host.binding)
    actions.push({ id: "initialize", kind: "command", label: en ? "Set up" : "完成首次设置", emphasis: "primary",
      pending: setup.busy, execute: () => setup.initialize(configuration) });
  return <CorePage<never> title={title} description={description} actions={actions}>
    {setup.canManage && setup.original && <Alert type="warning" title={en ? "Check the original setup receipt" : "请核对首次设置的原收据"} />}
    {setup.failure === "rejected" && <Alert type="error" title={en ? "Setup was rejected" : "首次设置已被拒绝"} />}
    <QueryState loading={setup.loading} error={setup.error} onRetry={setup.refetch}>
      {!setup.canManage ? <Alert type="info" title={en ? "Contact your administrator" : "请由管理员办理首次设置"} />
        : setup.binding ? <Alert type="info" title={en ? "Existing binding" : "已有绑定"} description={
          (en ? "Revision: " : "当前修订：") + setup.binding.revision} />
        : !setup.original && <Alert type="info" title={en ? "Not yet configured" : "尚未完成首次设置"} />}
    </QueryState>
  </CorePage>;
}
