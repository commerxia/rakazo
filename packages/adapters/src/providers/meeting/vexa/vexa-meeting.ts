import { createHmac, timingSafeEqual } from "node:crypto";
import type { MeetingJoinRequest, MeetingObservation, MeetingProvider } from "@rakazo/adapter-kit";
import { MeetingJoinRejected } from "@rakazo/adapter-kit";
import type { MeetingPlatform, MeetingTurn } from "@rakazo/contracts";
import { cancelResponseBody, parseRetryAfter, readBoundedJsonResponse } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";

const SECOND = 1000;
const MAX_SPEAKER_CHARS = 256;
const MAX_TURN_CHARS = 32_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
/** Deliveries older than this are replays, or a clock too far off to trust. */
const WEBHOOK_TOLERANCE_S = 10 * 60;
/** The planned meeting's title carries the session so `find` can recover a lost join response. */
const TITLE_PREFIX = "rakazo:";
const FALLBACK_SPEAKER = "Speaker";
const LIVE_STATUSES = new Set([
  "requested",
  "joining",
  "awaiting_admission",
  "needs_help",
  "active",
  "stopping",
]);

/** Vexa timestamps come without an offset at times; anything `Date` understands is accepted. */
const looseDate = z
  .string()
  .nullish()
  .transform((value) => {
    if (!value) return undefined;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date;
  });
const meetingId = z.union([z.number().int(), z.string().regex(/^\d+$/).transform(Number)]);
const meeting = z.object({
  id: meetingId,
  platform: z.string(),
  native_meeting_id: z.string(),
  status: z.string(),
  title: z.string().nullish(),
  start_time: looseDate,
  end_time: looseDate,
  data: z.record(z.string(), z.unknown()).nullish(),
  service_provenance: z.unknown().optional(),
});
type Meeting = z.infer<typeof meeting>;
const segment = z.object({
  speaker: z.string().nullish(),
  text: z.string(),
  start: z.number(),
  end: z.number().nullish(),
  completed: z.boolean().nullish(),
});
export type VexaSegment = z.infer<typeof segment>;
const transcript = meeting.extend({ segments: z.array(segment).nullish() });
const meetingList = z.object({ meetings: z.array(z.unknown()) });
const stopped = z.object({ status: z.string().optional(), meeting_id: meetingId.optional() });
const detail = z.object({ detail: z.unknown() });
/** Events carry the meeting under `data.meeting`, `meeting`, or as `data` itself. */
const event = z.object({
  event_type: z.string().optional(),
  event: z.string().optional(),
  data: z.unknown().optional(),
  meeting: z.unknown().optional(),
});

export interface VexaMeetingConfig {
  origin: string;
  apiKey: string;
  webhookSecret?: string;
  language?: string;
  /** Overrides the Rakazo bot's name as the meeting guest's display name. */
  botName?: string;
  deleteAfterImport?: boolean;
  fetch?: typeof fetch;
}

/**
 * The address Vexa uses for a Google Meet. Only the attendee code form is supported; lookup
 * links resolve to a code in the browser, which the bot cannot do.
 */
export function parseVexaMeeting(meetingUrl: string, platform: MeetingPlatform) {
  const url = URL.parse(meetingUrl.trim());
  const match =
    platform === "google_meet" && url?.hostname === "meet.google.com"
      ? /^\/([a-z]{3}-[a-z]{4}-[a-z]{3})\/?$/i.exec(url.pathname)
      : null;
  if (!match?.[1]) throw new MeetingJoinRejected();
  return { platform: "google_meet" as const, nativeMeetingId: match[1].toLowerCase() };
}

/**
 * `<platform>/<native id>/<meeting id>`: the link alone repeats for recurring meetings and the
 * service keeps one session per external id, so the meeting record's own id is part of it.
 */
export function vexaExternalId(value: Pick<Meeting, "platform" | "native_meeting_id" | "id">) {
  return `${value.platform}/${value.native_meeting_id}/${value.id}`;
}

function parseExternalId(externalId: string) {
  const match = /^([a-z_]+)\/([^/]+)\/(\d+)$/.exec(externalId);
  if (!match?.[1] || !match[2] || !match[3]) throw new Error("Meeting external id is invalid");
  return { platform: match[1], nativeMeetingId: match[2], id: Number(match[3]) };
}

export function vexaSessionTag(sessionId: string) {
  return `${TITLE_PREFIX}${sessionId}`;
}

export class VexaMeetingProvider implements MeetingProvider {
  constructor(private readonly config: VexaMeetingConfig) {}

  describe() {
    return {
      id: "vexa",
      contractVersion: "1",
      adapterVersion: "1",
      capabilities: { platforms: ["google_meet"] as const, polls: true },
    };
  }

  async join(input: MeetingJoinRequest, signal: AbortSignal) {
    const { platform, nativeMeetingId } = parseVexaMeeting(input.meetingUrl, input.platform);
    // Plan first, so the bot claims a record titled with the session and `find` can see it. A
    // refused plan only costs that recovery, so the join still goes ahead.
    const plan = await this.plan(nativeMeetingId, input.sessionId, signal);
    const response = await this.call("bots", signal, "POST", {
      platform,
      native_meeting_id: nativeMeetingId,
      bot_name: (this.options.botName ?? input.botName).slice(0, 100),
      ...(this.config.language ? { language: this.config.language } : {}),
      transcribe_enabled: true,
    });
    if (response.status === 409) {
      // A bot is already in that call: it is the one this session gets, and the plan it never
      // claimed goes, so `find` cannot mistake it for the bot later.
      cancelResponseBody(response);
      if (plan) await this.discard(plan.id, signal);
      const current = await this.live(platform, nativeMeetingId, signal);
      if (!current) throw new Error("Meeting provider reported a bot it does not list");
      return this.observe(current, input.sessionId);
    }
    if (response.status === 429 || response.status === 403) {
      cancelResponseBody(response);
      throw new MeetingJoinRejected(parseRetryAfter(response.headers.get("retry-after")) ?? 60_000);
    }
    if (response.status === 503) {
      const reason = await readDetail(response, signal);
      getLogger().warn("meeting.vexa_join_refused", { status: 503, detail: reason });
      throw new MeetingJoinRejected();
    }
    if ([400, 401, 404, 422].includes(response.status)) {
      cancelResponseBody(response);
      throw new MeetingJoinRejected();
    }
    return this.observe(await this.read(response, meeting, signal), input.sessionId);
  }

  async find(sessionId: string, signal: AbortSignal) {
    const { meetings } = await this.read(await this.call("meetings", signal), meetingList, signal);
    const tag = vexaSessionTag(sessionId);
    const match = meetings
      .flatMap((item) => {
        const parsed = meeting.safeParse(item);
        return parsed.success && parsed.data.title === tag ? [parsed.data] : [];
      })
      .sort((a, b) => b.id - a.id)[0];
    return match ? this.observe(match, sessionId) : null;
  }

  async get(externalId: string, signal: AbortSignal) {
    const current = await this.record(parseExternalId(externalId), signal);
    return current ? this.observe(current) : null;
  }

  async leave(externalId: string, signal: AbortSignal) {
    const ref = parseExternalId(externalId);
    // A newer meeting on the same link owns the bot now; this one is only history.
    const current = await this.lookup(ref.platform, ref.nativeMeetingId, signal);
    if (!current || current.id !== ref.id) {
      const past = await this.byId(ref.id, signal);
      return past
        ? this.observe(past)
        : { externalId, occurredAt: new Date(), status: "ended" as const };
    }
    if (current.status === "completed" || current.status === "failed") return this.observe(current);
    const response = await this.call(
      `bots/${encodeURIComponent(ref.platform)}/${encodeURIComponent(ref.nativeMeetingId)}`,
      signal,
      "DELETE",
    );
    if (response.status === 404) {
      cancelResponseBody(response);
      const gone = await this.byId(ref.id, signal);
      const observation = gone ? this.observe(gone) : undefined;
      if (observation?.status === "failed" || observation?.recordingId) return observation;
      // The bot has already left, so whatever it captured can be imported.
      return this.processing(externalId, ref.id);
    }
    if (!response.ok) {
      cancelResponseBody(response);
      throw new Error(`Meeting provider could not remove participant (HTTP ${response.status})`);
    }
    const result = await this.read(response, stopped, signal);
    return this.processing(externalId, result.meeting_id ?? ref.id);
  }

  async requestTranscript(recordingId: string, signal: AbortSignal) {
    const result = await this.read(
      await this.call(`transcripts/by-id/${recordingIdOf(recordingId)}`, signal),
      transcript,
      signal,
      MAX_TRANSCRIPT_BYTES,
    );
    return { id: recordingId, ready: transcriptReady(result) };
  }

  async transcriptReady(transcriptId: string, signal: AbortSignal) {
    const response = await this.call(`transcripts/by-id/${recordingIdOf(transcriptId)}`, signal);
    if (response.status === 404) {
      cancelResponseBody(response);
      return false;
    }
    return transcriptReady(await this.read(response, transcript, signal, MAX_TRANSCRIPT_BYTES));
  }

  async downloadTranscript(transcriptId: string, signal: AbortSignal): Promise<MeetingTurn[]> {
    const result = await this.read(
      await this.call(`transcripts/by-id/${recordingIdOf(transcriptId)}`, signal),
      transcript,
      signal,
      MAX_TRANSCRIPT_BYTES,
    );
    return vexaTurns(result.segments ?? []);
  }

  async deleteRecording(recordingId: string, signal: AbortSignal) {
    if (!this.config.deleteAfterImport) return;
    const response = await this.call(`meetings/${recordingIdOf(recordingId)}`, signal, "DELETE");
    cancelResponseBody(response);
    if (!response.ok && response.status !== 404) {
      throw new Error(`Meeting provider could not remove recording (HTTP ${response.status})`);
    }
  }

  verifyWebhook(body: string, headers: Headers): MeetingObservation | "ignored" | "invalid" {
    if (!verifyVexaSignature(this.config.webhookSecret, body, headers)) return "invalid";
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch (error) {
      if (error instanceof SyntaxError) return "invalid";
      throw error;
    }
    const decoded = event.safeParse(json);
    if (!decoded.success) return "ignored";
    const { data } = decoded.data;
    const record = [
      data && typeof data === "object" ? (data as { meeting?: unknown }).meeting : undefined,
      decoded.data.meeting,
      data,
    ]
      .map((candidate) => meeting.safeParse(candidate))
      .find((parsed) => parsed.success);
    if (!record?.success) return "ignored";
    return this.observe(record.data);
  }

  private observe(value: Meeting, sessionId = sessionIdOf(value.title)): MeetingObservation {
    const base = { externalId: vexaExternalId(value), sessionId, occurredAt: new Date() };
    switch (value.status) {
      case "idle":
      case "scheduled":
      case "requested":
      case "joining":
        return { ...base, status: "joining" };
      case "awaiting_admission":
      case "needs_help":
        return { ...base, status: "waiting" };
      case "active":
        return { ...base, status: "joined" };
      case "stopping":
        return { ...base, status: "leaving" };
      case "completed":
        return { ...base, status: "processing", recordingId: String(value.id) };
      case "failed":
        return { ...base, status: "failed", error: neverAdmitted(value) ? "admission" : "join" };
      default:
        return base;
    }
  }

  private processing(externalId: string, id: number): MeetingObservation {
    return { externalId, status: "processing", recordingId: String(id), occurredAt: new Date() };
  }

  /**
   * A planned meeting titled with the session, which the bot request claims. A refused plan only
   * costs `find`'s recovery of a lost join response, so the join still goes ahead without one.
   */
  private async plan(nativeMeetingId: string, sessionId: string, signal: AbortSignal) {
    const response = await this.call("meetings", signal, "POST", {
      meeting_url: `https://meet.google.com/${nativeMeetingId}`,
      title: vexaSessionTag(sessionId),
    });
    if (!response.ok) {
      cancelResponseBody(response);
      getLogger().warn("meeting.vexa_plan_refused", { status: response.status });
      return null;
    }
    const parsed = meeting.safeParse(
      await readBoundedJsonResponse<unknown>(response, MAX_RESPONSE_BYTES, signal),
    );
    return parsed.success ? parsed.data : null;
  }

  private async discard(id: number, signal: AbortSignal) {
    const response = await this.call(`meetings/${id}`, signal, "DELETE");
    cancelResponseBody(response);
    if (!response.ok && response.status !== 404) {
      getLogger().warn("meeting.vexa_plan_kept", { status: response.status });
    }
  }

  /** The newest meeting on a link with a bot in or on its way into the call. */
  private async live(platform: string, nativeMeetingId: string, signal: AbortSignal) {
    const { meetings } = await this.read(await this.call("meetings", signal), meetingList, signal);
    const match = meetings
      .flatMap((item) => {
        const parsed = meeting.safeParse(item);
        return parsed.success &&
          parsed.data.platform === platform &&
          parsed.data.native_meeting_id === nativeMeetingId &&
          LIVE_STATUSES.has(parsed.data.status)
          ? [parsed.data]
          : [];
      })
      .sort((a, b) => b.id - a.id)[0];
    return match ?? this.lookup(platform, nativeMeetingId, signal);
  }

  /** The meeting this external id names, wherever Vexa lists it now. */
  private async record(ref: ReturnType<typeof parseExternalId>, signal: AbortSignal) {
    const current = await this.lookup(ref.platform, ref.nativeMeetingId, signal);
    if (current?.id === ref.id) return current;
    return this.byId(ref.id, signal);
  }

  /** The newest meeting on a link, or null when this account has none. */
  private async lookup(platform: string, nativeMeetingId: string, signal: AbortSignal) {
    const response = await this.call(
      `meetings/${encodeURIComponent(platform)}/${encodeURIComponent(nativeMeetingId)}`,
      signal,
    );
    if (response.status === 404) {
      cancelResponseBody(response);
      return null;
    }
    return this.read(response, meeting, signal);
  }

  private async byId(id: number, signal: AbortSignal) {
    const response = await this.call(`transcripts/by-id/${id}`, signal);
    if (response.status === 404) {
      cancelResponseBody(response);
      return null;
    }
    return this.read(response, meeting, signal, MAX_TRANSCRIPT_BYTES);
  }

  private call(path: string, signal: AbortSignal, method = "GET", body?: unknown) {
    return (this.config.fetch ?? fetch)(`${this.config.origin}/${path}`, {
      method,
      headers: {
        "X-API-Key": this.config.apiKey,
        Accept: "application/json",
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      signal,
      redirect: "error",
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  }

  private async read<T>(
    response: Response,
    schema: z.ZodType<T>,
    signal: AbortSignal,
    maxBytes = MAX_RESPONSE_BYTES,
  ) {
    if (!response.ok) {
      cancelResponseBody(response);
      throw new Error(`Meeting provider returned HTTP ${response.status}`);
    }
    const parsed = schema.safeParse(
      await readBoundedJsonResponse<unknown>(response, maxBytes, signal),
    );
    if (!parsed.success) throw new Error("Meeting provider returned an unexpected response");
    return parsed.data;
  }
}

function recordingIdOf(value: string) {
  if (!/^\d+$/.test(value)) throw new Error("Meeting recording id is invalid");
  return value;
}

function sessionIdOf(title: string | null | undefined) {
  return title?.startsWith(TITLE_PREFIX) ? title.slice(TITLE_PREFIX.length) : undefined;
}

/** Only an outcome Vexa recorded says so; a plain failure reads as the bot not getting in. */
function neverAdmitted(value: Meeting) {
  const provenance = value.service_provenance;
  const outcomes = [
    value.data?.bot_outcome,
    provenance && typeof provenance === "object"
      ? (provenance as { bot_outcome?: unknown }).bot_outcome
      : undefined,
  ];
  return outcomes.some(
    (outcome) => typeof outcome === "string" && /never_admitted|not_admitted/.test(outcome),
  );
}

/** Done once Vexa closed the meeting, or once it ended with at least one finished segment. */
function transcriptReady(value: z.infer<typeof transcript>) {
  if (value.status === "completed" || value.status === "failed") return true;
  return Boolean(value.end_time && value.segments?.some((item) => item.completed !== false));
}

async function readDetail(response: Response, signal: AbortSignal) {
  try {
    const parsed = detail.safeParse(
      await readBoundedJsonResponse<unknown>(response, 8 * 1024, signal),
    );
    return parsed.success && typeof parsed.data.detail === "string"
      ? parsed.data.detail.slice(0, 500)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Finished segments in time order, consecutive segments of one speaker merged into a turn. A
 * turn longer than the contract allows is split at a space where possible.
 */
export function vexaTurns(segments: readonly VexaSegment[]): MeetingTurn[] {
  const turns: MeetingTurn[] = [];
  const usable = segments
    .filter((item) => item.completed !== false && item.text.trim())
    .sort((a, b) => a.start - b.start);
  for (const item of usable) {
    const speaker = (item.speaker?.trim() || FALLBACK_SPEAKER).slice(0, MAX_SPEAKER_CHARS);
    const text = item.text.trim();
    const last = turns.at(-1);
    if (last && last.speaker === speaker) {
      last.text = `${last.text} ${text}`;
      continue;
    }
    turns.push({ speaker, startMs: Math.max(0, Math.round(item.start * SECOND)), text });
  }
  return turns.flatMap(splitTurn);
}

function splitTurn(turn: MeetingTurn): MeetingTurn[] {
  if (turn.text.length <= MAX_TURN_CHARS) return [turn];
  const parts: MeetingTurn[] = [];
  let rest = turn.text;
  while (rest.length > MAX_TURN_CHARS) {
    const space = rest.lastIndexOf(" ", MAX_TURN_CHARS);
    const cut = space > MAX_TURN_CHARS / 2 ? space : MAX_TURN_CHARS;
    parts.push({ ...turn, text: rest.slice(0, cut).trimEnd() });
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push({ ...turn, text: rest });
  return parts;
}

/** `X-Webhook-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<body>")>`. */
export function verifyVexaSignature(
  secret: string | undefined,
  body: string,
  headers: Headers,
  now = Date.now(),
) {
  if (!secret) return false;
  const timestamp = headers.get("x-webhook-timestamp");
  const signature = headers.get("x-webhook-signature");
  if (!timestamp || !signature || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(now / SECOND - Number(timestamp)) > WEBHOOK_TOLERANCE_S) return false;
  const digest = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest();
  return signature.split(",").some((candidate) => {
    const hex = candidate.trim().replace(/^sha256=/, "");
    if (!/^[0-9a-f]+$/i.test(hex)) return false;
    const given = Buffer.from(hex, "hex");
    return given.length === digest.length && timingSafeEqual(digest, given);
  });
}
