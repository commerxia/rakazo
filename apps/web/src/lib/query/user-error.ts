import { errorHelpUrl } from "@rakazo/core";
import { errorText } from "@rakazo/i18n/user-error";

export { errorCode } from "@rakazo/core";
export {
  authErrorText,
  credentialIssueText,
  errorText,
  voiceAccountErrorText,
} from "@rakazo/i18n/user-error";

import { linkOr } from "../links";

/** Keep the documented error code's help link when turning a failure into UI copy. */
export function errorDetails(error: unknown, fallback?: string) {
  const helpUrl = errorHelpUrl(error);
  // JEFA: a deployment's own troubleshooting page stands in for Rakazo's.
  return {
    message: errorText(error, fallback),
    helpUrl: helpUrl === undefined ? undefined : linkOr("docsTroubleshooting", helpUrl),
  };
}

export type ErrorDetails = ReturnType<typeof errorDetails>;
