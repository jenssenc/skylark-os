/// <reference types="vite/client" />
declare module "virtual:core-manifest" {
  import type { CoreManifest } from "@rental-os/core-contracts";
  const manifest: CoreManifest;
  export default manifest;
}
declare module "virtual:tickets-collaborations" {
  const entries: import("./tickets-collaboration-metadata").TicketsCollaborationEntry[];
  export default entries;
}
declare module "virtual:tickets-read-collaboration" {
  const selection: import("./tickets-collaboration-metadata").TicketsReadCollaborationSelection | undefined;
  export default selection;
}
