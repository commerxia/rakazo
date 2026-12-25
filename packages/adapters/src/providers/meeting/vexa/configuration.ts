import { VexaMeetingProvider } from "./vexa-meeting.js";

/**
 * A self-hosted Vexa server. It reuses the Recall key setting, so a deployment switches
 * providers by changing `MEETING_PROVIDER` and `MEETING_API_KEY` and adding the server address.
 */
export function configuredVexaMeeting(source: NodeJS.ProcessEnv) {
  const apiKey = source.MEETING_API_KEY?.trim();
  const address = source.MEETING_VEXA_URL?.trim();
  if (!apiKey || !address) {
    throw new Error("The Vexa meeting provider needs a server URL and API key");
  }
  const url = URL.parse(address);
  const insecureAllowed = source.NODE_ENV !== "production";
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" && !(insecureAllowed && url.protocol === "http:"))
  ) {
    throw new Error("MEETING_VEXA_URL must be an https origin");
  }
  const webhookSecret = source.MEETING_WEBHOOK_SECRET?.trim() || undefined;
  const language = source.MEETING_VEXA_LANGUAGE?.trim() || undefined;
  // One display name for every bot the deployment sends, so hosts see the same guest each time.
  const botName = source.MEETING_VEXA_BOT_NAME?.trim() || undefined;
  const deleteAfterImport = source.MEETING_VEXA_DELETE_AFTER_IMPORT?.trim() === "true";
  const meeting = new VexaMeetingProvider({
    origin: url.href.replace(/\/$/, ""),
    apiKey,
    webhookSecret,
    language,
    botName,
    deleteAfterImport,
  });
  return { meeting };
}
