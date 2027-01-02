/** 普通争议可单独核对原单资金。金额仅在当前订单、案件、检查版本和登录范围内短暂显示。 */
import { useLayoutEffect, useRef, useState } from "react";
import { ActionButton, Alert, RecordDetailStack, RecordFacts } from "@rental-os/platform-admin/ui";
import type { InspectionClaimFundsView, InspectionClaimsView } from "@rental-os/rental-core/clients/staff";
import type { useInspectionClaims } from "./useInspectionClaims";
import { InsuranceClaimAmount } from "./InsuranceClaimCaseFacts";
import { ClaimOrderFundSources, matchClaimOrderSources } from "./InsuranceClaimFundSources";
import { insuranceClaimFundReasons, useInsuranceClaimCaseText } from "./insurance-claim-case-messages";

function matchesLosses(view: InspectionClaimsView, funds: InspectionClaimFundsView) {
  const key = (source: { inspectionId: string; exceptionIndex: number }) => JSON.stringify([source.inspectionId, source.exceptionIndex]);
  const items = new Map(view.items.filter(item => item.caseId === funds.caseId).map(item => [key(item), item]));
  for (const sources of [funds.customerFunds, funds.partner]) {
    if (!sources) continue;
    const losses = sources.losses;
    if (!items.size || !Array.isArray(losses) || losses.length !== items.size
      || new Set(losses.map(loss => key(loss.source))).size !== items.size) return false;
    for (const loss of losses) {
      const item = items.get(key(loss.source));
      if (!item || item.assessed !== loss.assessed || ("inspectionRevision" in loss
        && (loss.inspectionRevision !== item.revision || item.chargeNet !== loss.customerCharge))) return false;
    }
  }
  return true;
}

export function InspectionClaimFunds({ operation, caseId }: { operation: ReturnType<typeof useInspectionClaims>; caseId: string }) {
  const { t } = useInsuranceClaimCaseText();
  const [funds, setFunds] = useState<InspectionClaimFundsView>();
  const [problem, setProblem] = useState<string>();
  const generation = useRef(0);
  useLayoutEffect(() => () => { generation.current++; }, []);
  const load = async () => {
    const ticket = ++generation.current;
    setFunds(undefined); setProblem(undefined);
    const unavailable = t("资金暂不可核，请刷新本单争议并核对财务权限。");
    try {
      const value = await operation.readFunds(caseId);
      if (ticket !== generation.current || !operation.canReadFunds()) throw new Error(unavailable);
      if (!operation.view || !matchClaimOrderSources(value, value) || !matchesLosses(operation.view, value)) throw new Error(unavailable);
      setFunds(value);
    } catch {
      if (ticket === generation.current && operation.canReadFunds()) setProblem(unavailable);
      throw new Error(unavailable);
    }
  };
  if (!operation.canReadFunds()) return null;
  const customer = funds?.customerFunds;
  return <RecordDetailStack>
    <ActionButton variant="secondary" label={t(funds ? "刷新本案资金" : "核对本案资金")} onAction={load} />
    {problem && <Alert type="warning" title={problem} />}
    {funds && <>
      <Alert type="info" title={t("收退金额按整单列示。请逐项核对客户应收，不能将整单实收或未抵扣的押金计为本案赔偿。")} />
      <RecordFacts items={[
        { key: "net", label: t("原单租金与费用净实收"), value: <InsuranceClaimAmount value={customer?.rental?.netReceived} currency={funds.currency} /> },
        { key: "captured", label: t("原单押金抵扣"), value: <InsuranceClaimAmount value={customer?.deposit?.captured} currency={funds.currency} /> },
        { key: "balance", label: t("原单押金余额"), value: <InsuranceClaimAmount value={customer?.deposit?.balance} currency={funds.currency} /> },
        { key: "gaps", label: t("待核依据"), value: insuranceClaimFundReasons(t, funds.gaps), wide: true },
        { key: "version", label: t("资金关联来源版本"), value: funds.sourceVersion, wide: true }
      ]} />
      <ClaimOrderFundSources sources={funds} disabled={operation.busy} assertCurrent={() => {
        if (!operation.canReadFunds()) throw new Error(t("资金暂不可核，请刷新本单争议并核对财务权限。"));
      }} />
    </>}
  </RecordDetailStack>;
}
