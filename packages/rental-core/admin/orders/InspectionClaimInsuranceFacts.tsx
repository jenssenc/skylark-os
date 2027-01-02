/** 冻结报价与已签发保单分别展示原版本。金额缺失待核，原条款始终作为文本显示。 */
import { useLocale } from "@rental-os/platform-admin/locale";
import { ListSection, RecordDetailStack, RecordDisclosure, RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { formatRentalMoney } from "@rental-os/rental-core";
import type { InsuranceOffer, InsurancePolicy, InsuranceProduct } from "@rental-os/rental-core/clients/staff";
import { insuranceCaseTime } from "./InsuranceClaimCaseFacts";
import { useInsuranceText } from "./inspection-claim-insurance-messages";

export function InsuranceProductFacts({ product }: { product: InsuranceProduct }) {
  const { t } = useInsuranceText();
  const at = (value: string) => insuranceCaseTime(value) ?? t("待核实");
  const subjectKinds = { serialized: "按序列号实物", quantity: "按数量实物", order_line: "原订单行" };
  return <RecordDetailStack><p>{t("原件时间统一换算为 UTC，保留原小数精度。")}</p><RecordFacts items={[
    { key: "name", label: t("保险产品"), value: product.name },
    { key: "insurer", label: t("保险人"), value: product.insurer.name + " · " + product.insurer.id },
    { key: "id", label: t("原产品与版本"), value: product.productId + " · " + product.productVersion, wide: true },
    { key: "terms", label: t("原条款与版本"), value: product.termsVersion },
    { key: "hash", label: t("条款摘要"), value: product.termsHash, wide: true },
    { key: "regions", label: t("原产品适用区域"), value: product.regions.join(" · "), wide: true },
    { key: "categories", label: t("原产品适用品类"), value: product.categoryCodes.join(" · "), wide: true },
    { key: "models", label: t("原产品限定商品"), value: product.itemGroupIds.length ? product.itemGroupIds.join(" · ") : t("未限定具体商品"), wide: true },
    { key: "subjects", label: t("原产品标的类型"), value: product.subjectKinds.map(kind => t(subjectKinds[kind])).join(" · ") },
    { key: "validity", label: t("原产品有效期间（UTC）"), value: at(product.validFrom) + " → " + at(product.validTo), wide: true },
    { key: "amend", label: t("原产品批改许可"), value: t(product.changeSupported ? "允许" : "不允许") },
    { key: "cancel", label: t("原产品退保许可"), value: t(product.cancellationSupported ? "允许" : "不允许") }
  ]} /><p>{t("产品适用条件不替代保险人原资格结论，也不改写已签发保单。")}</p>
    <RecordDisclosure title={t("条款原文")}><p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{product.terms}</p></RecordDisclosure></RecordDetailStack>;
}

export function InsuranceCoverageFacts({ value }: { value: InsuranceOffer | InsurancePolicy }) {
  const { t } = useInsuranceText(), { locale } = useLocale(), { compact, toggle } = useCompactList();
  const at = (value: string | null) => insuranceCaseTime(value) ?? t("待核实");
  const money = (n: unknown) => typeof n === "number" && Number.isFinite(n) && value.currency ? formatRentalMoney(n, value.currency) : t("待核实");
  const parties = ["policyholder", "insured", "beneficiary"] as const;
  const labels = { policyholder: "投保人", insured: "被保险人", beneficiary: "受益人" };
  const eligibility = { region: "区域资格", subject: "标的资格", parties: "主体资格", period: "期间资格", pre_existing_risk: "既有风险与事故" };
  return <RecordDetailStack><InsuranceProductFacts product={value.product} />
    <RecordFacts items={[
      ...parties.map(key => ({ key, label: t(labels[key]), value: value[key].label + " · " + value[key].id + " · " + value[key].version, wide: true })),
      { key: "region", label: t("保险区域"), value: value.region },
      { key: "from", label: t("承保开始（UTC）"), value: at(value.coverageFrom) },
      { key: "to", label: t("承保结束（UTC）"), value: at(value.coverageTo) },
      { key: "premium", label: t("原保费报价"), value: money(value.premium) },
      { key: "sumInsured", label: t("原保险金额"), value: money(value.sumInsured) },
      { key: "deductible", label: t("原免赔额"), value: money(value.deductible) },
      { key: "evidence", label: t("原依据"), value: value.evidenceReference, wide: true },
      ...("offerId" in value ? [
        { key: "quote", label: t("保险人原报价号"), value: value.quoteReference },
        { key: "expires", label: t("冻结报价有效至（UTC）"), value: at(value.expiresAt) },
        { key: "delta", label: t("本次保费变化"), value: money(value.premiumDelta) },
        { key: "refund", label: t("预计退费报价"), value: money(value.expectedRefund) }
      ] : [
        { key: "no", label: t("原保单号"), value: value.policyNo },
        { key: "version", label: t("原保单版本"), value: value.policyVersion + " · " + value.sequence },
        { key: "application", label: t("保险人原申请号"), value: value.externalApplicationId },
        { key: "effective", label: t("原生效时间（UTC）"), value: at(value.effectiveAt) },
        { key: "issued", label: t("原出单时间（UTC）"), value: at(value.issuedAt) },
        { key: "cancelled", label: t("原退保时点（UTC）"), value: value.cancelledAt === null ? "—" : at(value.cancelledAt) }
      ])
    ]} />
    <ListSection title={t("保险原标的")} extra={toggle}>
      <Table dataSource={value.subjects} rowKey={row => JSON.stringify([row.kind, row.allocationId, row.orderLineId])} pagination={false}
        scroll={{ x: "max-content" }} compactRow={compact ? row => <RecordFacts items={[
          { key: "line", label: t("原订单行"), value: row.orderLineId, wide: true },
          { key: "allocation", label: t("原分配"), value: row.allocationId ?? "—" },
          { key: "model", label: t("型号"), value: row.itemGroupId },
          { key: "asset", label: t("原资产"), value: row.assetId ?? "—" },
          { key: "quantity", label: t("数量"), value: row.quantity.toLocaleString(locale) },
          { key: "period", label: t("原保障期间（UTC）"), value: at(row.coverageFrom) + " → " + at(row.coverageTo), wide: true }
        ]} /> : undefined} columns={[
          { title: t("原订单行"), dataIndex: "orderLineId" }, { title: t("原分配"), render: (_, row) => row.allocationId ?? "—" },
          { title: t("型号"), dataIndex: "itemGroupId" }, { title: t("原资产"), render: (_, row) => row.assetId ?? "—" },
          { title: t("数量"), dataIndex: "quantity" },
          { title: t("原保障期间（UTC）"), render: (_, row) => at(row.coverageFrom) + " → " + at(row.coverageTo) }
        ]} />
    </ListSection>
    {"eligibility" in value && <RecordDisclosure title={t("原资格与事故依据")}>
      {value.eligibility.map(row => <RecordFacts key={row.rule} items={[
        { key: "rule", label: t(eligibility[row.rule]), value: t(row.passed ? "原依据已通过" : "原依据未通过") },
        { key: "reason", label: t("原依据"), value: row.reason + " · " + row.evidenceReference, wide: true }
      ]} />)}
    </RecordDisclosure>}
  </RecordDetailStack>;
}
