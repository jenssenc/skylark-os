/** 联运原件按企业和单证绑定。未采用的文件仅本人可见，采用后仍需当前计划读权与原件准确版本。 */
import type { StoredFileAsset } from "@rental-os/platform-server/files";
import type { PlansContext, PlansDependencies } from "../transport-plans/ports";
import { createAttachmentAuthority } from "./authority";
import type { AttachmentProof, AttachmentTarget } from "./contracts";
import type { AttachmentContext, AttachmentContexts, AttachmentFiles, TransportDocumentAttachmentDependencies } from "./ports";
import { attachmentDenied, attachmentSnapshot, attachmentTarget, currentAttachmentActor, frozenAttachmentProof, inspectAttachmentIn } from "./shared";

const mimes = ["image/jpeg", "image/png", "application/pdf"];
type Target = Extract<AttachmentTarget, { scene: "transport_document" }>;

export function createTransportDocumentAttachments<Native>(contexts: AttachmentContexts<Native>, files: AttachmentFiles<Native>,
  input: TransportDocumentAttachmentDependencies<Native>) {
  function join(original: AttachmentContext<Native> | PlansContext, write: boolean) {
    const { attachment, plans } = input.contextIn(original, write);
    currentAttachmentActor(attachment);
    if (!attachment.native || attachment.principal.audience !== "operator" || attachment.write !== write
      || ("native" in original && original.native !== attachment.native)
      || attachment.principal !== original.principal || plans.principal !== original.principal
      || !Object.is(attachment.store, original.store) || !Object.is(plans.store, original.store)
      || !Object.is(attachment.access, original.access) || !Object.is(plans.access, original.access))
      return attachmentDenied("联运单证须沿原企业身份和文件事务办理");
    return { attachment, plans };
  }

  async function basis(context: PlansContext, target: Target, write: boolean) {
    const { enterpriseId, id } = target;
    const value = await input.plans.workflow.get(context, "document", id);
    await input.plans.assertReadIn(context, { kind: "document", value }, enterpriseId, "owner");
    if (write) {
      await input.plans.workflow.enterprise(context, enterpriseId, "plans:manage", true);
      if (value.state === "pending_review") return attachmentDenied("待复核的签发原件须退回后补正");
    }
    return value;
  }
  async function authorizeTargetIn(context: AttachmentContext<Native>, target: AttachmentTarget, write: boolean) {
    if (target.scene !== "transport_document") return attachmentDenied();
    await basis(join(context, write).plans, target, write);
  }
  async function assertAssetIn(context: AttachmentContext<Native>, asset: StoredFileAsset, operation: "receipt" | "complete" | "download") {
    const target = attachmentTarget(asset);
    if (target.scene !== "transport_document" || asset.tenantId !== context.tenantId || !mimes.includes(asset.mimeType)) return attachmentDenied();
    const completing = operation === "complete", { plans } = join(context, completing);
    const current = await basis(plans, target, completing);
    if (completing || asset.status !== "active") {
      if (asset.uploadedBy !== plans.access.userId || operation === "download") return attachmentDenied();
      return;
    }
    const proof = frozenAttachmentProof(asset);
    if (asset.uploadedBy === plans.access.userId) return;
    for (let revision = current.revision; revision > 0; revision--) {
      const row = revision === current.revision ? current : await plans.store.transportPlans.version("document", target.id, revision);
      if (!row || row.id !== target.id || row.enterpriseId !== target.enterpriseId || row.orderId !== current.orderId
        || row.tenantId !== context.tenantId || row.revision !== revision) return attachmentDenied();
      if (row.state !== "draft" && row.registration.originalFile && attachmentSnapshot(row.registration.originalFile) === attachmentSnapshot(proof)) return;
    }
    return attachmentDenied("原件尚未被本单证采用或已不是原存档版本");
  }
  const domain = { authorizeTargetIn, assertAssetIn };
  const base = createAttachmentAuthority("transport_document", contexts, domain);
  const authority = { ...base, async assertUpload(...args: Parameters<typeof base.assertUpload>) {
    if (!mimes.includes(args[0].request.mimeType)) return attachmentDenied("联运单证只接受 JPEG、PNG 或 PDF 原件");
    return base.assertUpload(...args);
  } };
  const verifySignedFileIn: NonNullable<PlansDependencies["verifySignedFileIn"]> = async (context, document, proof: AttachmentProof, use) => {
    const holding = use !== "read", registering = use === "register";
    const { attachment, plans } = join(context, holding);
    const target: Target = { scene: "transport_document", id: document.id, enterpriseId: document.enterpriseId };
    const expected = attachmentSnapshot(document), expectedProof = attachmentSnapshot(proof);
    if (!registering && (document.state === "draft" || !document.registration.originalFile
      || attachmentSnapshot(document.registration.originalFile) !== expectedProof)) return attachmentDenied("原签发修订未采用该文件");
    const { proof: original } = await inspectAttachmentIn(files, attachment, proof.fileId, async asset => {
      if (attachmentSnapshot(attachmentTarget(asset)) !== attachmentSnapshot(target) || !mimes.includes(asset.mimeType)
        || registering && asset.uploadedBy !== plans.access.userId) return attachmentDenied("须选用本企业本单证的原上传文件");
      const latest = await basis(plans, target, registering);
      const saved = use === "read" && document.revision < latest.revision
        ? await plans.store.transportPlans.version("document", document.id, document.revision) : latest;
      if (!saved || attachmentSnapshot(saved) !== expected || attachmentSnapshot(frozenAttachmentProof(asset)) !== expectedProof)
        return attachmentDenied("签发修订或文件版本已变化");
      if (use === "review") await input.plans.workflow.enterprise(plans, target.enterpriseId, "plans:confirm", true);
    }, holding);
    if (attachmentSnapshot(original) !== expectedProof || join(context, holding).attachment.native !== attachment.native) return attachmentDenied();
  };
  return { ...domain, authority, verifySignedFileIn };
}
