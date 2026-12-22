import { createHmac } from "node:crypto";

export const VEXA_ORIGIN = "https://vexa.example.test";
export const VEXA_API_KEY = "fake-vexa-key";
export const vexaWebhookSecret = "fake-vexa-webhook-secret";
export const NATIVE_MEETING_ID = "abc-defg-hij";

const LIVE = new Set([
  "requested",
  "joining",
  "awaiting_admission",
  "needs_help",
  "active",
  "stopping",
]);
const PLANNED = new Set(["idle", "scheduled"]);

export interface VexaRecord {
  id: number;
  platform: string;
  native_meeting_id: string;
  status: string;
  title?: string | null;
  bot_name?: string;
  language?: string;
  start_time?: string | null;
  end_time?: string | null;
  data?: Record<string, unknown>;
}

/** One speaker split over two segments, then another speaker, then an unfinished segment. */
export const vexaSegments = [
  {
    segment_id: 1,
    speaker: "Alex Rivera",
    text: "We agreed to send",
    start: 0,
    end: 1.2,
    language: "en",
    completed: true,
    confidence: 0.9,
  },
  {
    segment_id: 2,
    speaker: "Alex Rivera",
    text: " the launch draft on Friday.",
    start: 1.25,
    end: 2.6,
    language: "en",
    completed: true,
    confidence: 0.9,
  },
  {
    segment_id: 3,
    speaker: "Sam Chen",
    text: "I will check the final copy.",
    start: 14.2004,
    end: 16,
    language: "en",
    completed: true,
    confidence: 0.8,
  },
  {
    segment_id: 4,
    speaker: null,
    text: "And then",
    start: 20,
    end: 21,
    language: "en",
    completed: false,
    confidence: 0.2,
  },
];

export function signedVexaEvent(
  value: unknown,
  secret = vexaWebhookSecret,
  timestamp = Math.floor(Date.now() / 1000),
) {
  const raw = JSON.stringify(value);
  const digest = createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex");
  return {
    raw,
    headers: new Headers({
      "X-Webhook-Timestamp": String(timestamp),
      "X-Webhook-Signature": `sha256=${digest}`,
    }),
  };
}

/** A Vexa server over `fetch`: plan, bot, meeting list and lookup, stop, transcript, delete. */
export class VexaEmulator {
  requests: Array<{ method: string; path: string; body: unknown }> = [];
  meetings: VexaRecord[] = [];
  /** What `POST /bots` answers when it is not the record. */
  joinStatus = 201;
  /** The status a freshly requested bot reports. */
  botStatus = "active";
  /** When true, a stopped bot's meeting is completed at once with the fixture segments. */
  stopCompletes = true;
  segments: unknown[] = vexaSegments;
  private nextId = 41;

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    this.requests.push({ method, path: url.pathname, body });
    if (new Headers(init?.headers).get("x-api-key") !== VEXA_API_KEY) {
      return Response.json({ detail: "Invalid API key" }, { status: 401 });
    }
    const parts = url.pathname.split("/").filter(Boolean);

    if (method === "POST" && url.pathname === "/meetings") {
      const code = /meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})/i.exec(body.meeting_url)?.[1];
      if (!code) return Response.json({ detail: "Unsupported meeting URL" }, { status: 422 });
      const record = this.add("google_meet", code.toLowerCase(), "scheduled", body.title);
      return Response.json(record, { status: 201 });
    }
    if (method === "POST" && url.pathname === "/bots") {
      const link = { platform: body.platform, native_meeting_id: body.native_meeting_id };
      if (this.meetings.some((item) => sameLink(item, link) && LIVE.has(item.status))) {
        return Response.json({ detail: "Bot already active" }, { status: 409 });
      }
      if (this.joinStatus !== 201) {
        return Response.json(
          { detail: `Refused with ${this.joinStatus}` },
          { status: this.joinStatus, headers: { "retry-after": "45" } },
        );
      }
      const planned = this.newest(link, (item) => PLANNED.has(item.status));
      const record =
        planned ?? this.add(link.platform, link.native_meeting_id, this.botStatus, null);
      record.status = this.botStatus;
      record.bot_name = body.bot_name;
      record.language = body.language;
      record.start_time = "2026-11-19T18:00:00";
      return Response.json(record, { status: 201 });
    }
    if (method === "GET" && url.pathname === "/meetings") {
      return Response.json({ meetings: this.meetings });
    }
    if (method === "GET" && parts[0] === "meetings" && parts.length === 3) {
      const record = this.newest({ platform: parts[1]!, native_meeting_id: parts[2]! });
      return record ? Response.json(record) : Response.json({ detail: "none" }, { status: 404 });
    }
    if (method === "DELETE" && parts[0] === "bots" && parts.length === 3) {
      const record = this.newest({ platform: parts[1]!, native_meeting_id: parts[2]! }, (item) =>
        LIVE.has(item.status),
      );
      if (!record) return Response.json({ detail: "No active bot" }, { status: 404 });
      record.status = "stopping";
      if (this.stopCompletes) {
        record.status = "completed";
        record.end_time = "2026-11-19T18:30:00";
      }
      return Response.json({ status: "stopping", meeting_id: record.id });
    }
    if (method === "GET" && parts[0] === "transcripts" && parts[1] === "by-id") {
      const record = this.meetings.find((item) => String(item.id) === parts[2]);
      if (!record) return Response.json({ detail: "Not found" }, { status: 404 });
      return Response.json({ ...record, segments: this.segments, recordings: [] });
    }
    if (method === "DELETE" && parts[0] === "meetings" && parts.length === 2) {
      const index = this.meetings.findIndex((item) => String(item.id) === parts[1]);
      if (index < 0) return Response.json({ detail: "Not found" }, { status: 404 });
      this.meetings.splice(index, 1);
      return new Response(null, { status: 204 });
    }
    return Response.json({ detail: "Not found" }, { status: 404 });
  };

  add(platform: string, nativeMeetingId: string, status: string, title: string | null) {
    const record: VexaRecord = {
      id: this.nextId++,
      platform,
      native_meeting_id: nativeMeetingId,
      status,
      title,
      start_time: null,
      end_time: null,
    };
    this.meetings.push(record);
    return record;
  }

  private newest(
    link: Pick<VexaRecord, "platform" | "native_meeting_id">,
    where: (item: VexaRecord) => boolean = () => true,
  ) {
    return this.meetings
      .filter((item) => sameLink(item, link) && where(item))
      .sort((a, b) => b.id - a.id)[0];
  }
}

function sameLink(a: Pick<VexaRecord, "platform" | "native_meeting_id">, b: typeof a) {
  return a.platform === b.platform && a.native_meeting_id === b.native_meeting_id;
}
