import { oc } from "@orpc/contract";
import { AttentionListOutputSchema, SignInConnectorsOutputSchema } from "./attention.js";

export const attentionRpc = {
  attention: {
    /** Everything waiting on the signed-in person across the Spaces they belong to. */
    list: oc.output(AttentionListOutputSchema),
    /** The connectors the deployment has a newly signed-in person connect before the app opens. */
    signInConnectors: oc.output(SignInConnectorsOutputSchema),
  },
};
