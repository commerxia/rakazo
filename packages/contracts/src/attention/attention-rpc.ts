import { oc } from "@orpc/contract";
import { AttentionListOutputSchema } from "./attention.js";

export const attentionRpc = {
  attention: {
    /** Everything waiting on the signed-in person across the Spaces they belong to. */
    list: oc.output(AttentionListOutputSchema),
  },
};
