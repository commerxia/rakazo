import type { MeetingJoinRequest } from "@rakazo/adapter-kit";
import { MeetingJoinRejected } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { configuredVexaMeeting } from "./configuration.js";
import {
  parseVexaMeeting,
  VexaMeetingProvider,
  verifyVexaSignature,
  vexaTurns,
} from "./vexa-meeting.js";
import {
  NATIVE_MEETING_ID,
  signedVexaEvent,
  VEXA_API_KEY,
  VEXA_ORIGIN,
  VexaEmulator,
  vexaSegments,
  vexaWebhookSecret,
} from "./vexa-meeting-emulator.test-support.js";

const input: MeetingJoinRequest = {
  sessionId: "meeting-session-123",
  platform: "google_meet",
  meetingUrl: `https://meet.google.com/${NATIVE_MEETING_ID}`,
  botName: "JEFA · Rakazo",
  expiresAt: new Date("2026-11-19T19:30:00.000Z"),
};
const signal = new AbortController().signal;
const turns = [
  { speaker: "Alex Rivera", startMs: 0, text: "We agreed to send the launch draft on Friday." },
  { speaker: "Sam Chen", startMs: 14200, text: "I will check the final copy." },
];

function provider(
  emulator = new VexaEmulator(),
  options: { webhookSecret?: string; language?: string; deleteAfterImport?: boolean } = {
    webhookSecret: vexaWebhookSecret,
  },
) {
  return new VexaMeetingProvider({
    origin: VEXA_ORIGIN,
    apiKey: VEXA_API_KEY,
    fetch: emulator.fetch,
    ...options,
  });
}

describe("Vexa meeting provider", () => {
  it("plans, joins, finds, polls, leaves, and imports a Google Meet", async () => {
    const emulator = new VexaEmulator();
    const vexa = provider(emulator, { language: "es", deleteAfterImport: true });
    expect(vexa.describe().capabilities).toEqual({ platforms: ["google_meet"], polls: true });

    const joined = await vexa.join(input, signal);
    expect(emulator.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "POST /meetings",
      "POST /bots",
    ]);
    expect(emulator.requests[0]?.body).toEqual({
      meeting_url: input.meetingUrl,
      title: "rakazo:meeting-session-123",
    });
    expect(emulator.requests[1]?.body).toEqual({
      platform: "google_meet",
      native_meeting_id: NATIVE_MEETING_ID,
      bot_name: input.botName,
      language: "es",
      transcribe_enabled: true,
    });
    const id = emulator.meetings[0]!.id;
    expect(joined).toMatchObject({
      externalId: `google_meet/${NATIVE_MEETING_ID}/${id}`,
      sessionId: input.sessionId,
      status: "joined",
    });
    // The bot claimed the planned record, so the session tag survives for recovery.
    expect(emulator.meetings).toHaveLength(1);
    expect(await vexa.find(input.sessionId, signal)).toMatchObject({
      externalId: joined.externalId,
      sessionId: input.sessionId,
      status: "joined",
    });
    expect(await vexa.find("another-session", signal)).toBeNull();
    expect(await vexa.get(joined.externalId, signal)).toMatchObject({ status: "joined" });

    const left = await vexa.leave(joined.externalId, signal);
    expect(left).toMatchObject({
      externalId: joined.externalId,
      status: "processing",
      recordingId: String(id),
    });
    expect(await vexa.requestTranscript(String(id), signal)).toEqual({
      id: String(id),
      ready: true,
    });
    expect(await vexa.transcriptReady(String(id), signal)).toBe(true);
    expect(await vexa.downloadTranscript(String(id), signal)).toEqual(turns);
    await vexa.deleteRecording(String(id), signal);
    expect(emulator.meetings).toHaveLength(0);
  });

  it("keeps the meeting on the server unless deletion after import is enabled", async () => {
    const emulator = new VexaEmulator();
    const joined = await provider(emulator).join(input, signal);
    await provider(emulator).deleteRecording(joined.externalId.split("/")[2]!, signal);
    expect(emulator.meetings).toHaveLength(1);
    expect(emulator.requests.some(({ method }) => method === "DELETE")).toBe(false);
  });

  it("still joins when the plan is refused and reports a waiting bot", async () => {
    const emulator = new VexaEmulator();
    emulator.botStatus = "awaiting_admission";
    const planning = emulator.fetch;
    emulator.fetch = async (url, init) =>
      init?.method === "POST" && new URL(String(url)).pathname === "/meetings"
        ? Response.json({ detail: "plans are off" }, { status: 400 })
        : planning(url, init);
    const vexa = provider(emulator);
    const joined = await vexa.join(input, signal);
    expect(joined).toMatchObject({ sessionId: input.sessionId, status: "waiting" });
    expect(await vexa.find(input.sessionId, signal)).toBeNull();
  });

  it("maps every Vexa status onto the contract", async () => {
    const emulator = new VexaEmulator();
    const record = emulator.add("google_meet", NATIVE_MEETING_ID, "requested", null);
    const externalId = `google_meet/${NATIVE_MEETING_ID}/${record.id}`;
    const vexa = provider(emulator);
    const statusOf = async (status: string, data?: Record<string, unknown>) => {
      record.status = status;
      record.data = data;
      const observed = await vexa.get(externalId, signal);
      return [observed?.status, observed?.error, observed?.recordingId];
    };
    expect(await statusOf("requested")).toEqual(["joining", undefined, undefined]);
    expect(await statusOf("joining")).toEqual(["joining", undefined, undefined]);
    expect(await statusOf("awaiting_admission")).toEqual(["waiting", undefined, undefined]);
    expect(await statusOf("needs_help")).toEqual(["waiting", undefined, undefined]);
    expect(await statusOf("active")).toEqual(["joined", undefined, undefined]);
    expect(await statusOf("stopping")).toEqual(["leaving", undefined, undefined]);
    expect(await statusOf("completed")).toEqual(["processing", undefined, String(record.id)]);
    expect(await statusOf("failed")).toEqual(["failed", "join", undefined]);
    expect(await statusOf("failed", { bot_outcome: "never_admitted" })).toEqual([
      "failed",
      "admission",
      undefined,
    ]);
    expect(await statusOf("something_new")).toEqual([undefined, undefined, undefined]);
  });

  it("adopts the bot already in the call on a 409", async () => {
    const emulator = new VexaEmulator();
    const active = emulator.add("google_meet", NATIVE_MEETING_ID, "active", null);
    const vexa = provider(emulator);
    const joined = await vexa.join(input, signal);
    expect(joined).toMatchObject({
      externalId: `google_meet/${NATIVE_MEETING_ID}/${active.id}`,
      sessionId: input.sessionId,
      status: "joined",
    });
    // The plan the bot never claimed is gone, so only the live record remains.
    expect(emulator.meetings).toEqual([active]);
    expect(await vexa.find(input.sessionId, signal)).toBeNull();
  });

  it("asks for a later retry on concurrency limits and gives up without transcription", async () => {
    const emulator = new VexaEmulator();
    emulator.joinStatus = 429;
    await expect(provider(emulator).join(input, signal)).rejects.toMatchObject({
      retryAfterMs: 45_000,
    });
    emulator.joinStatus = 503;
    const refusal = await provider(emulator)
      .join(input, signal)
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(MeetingJoinRejected);
    expect((refusal as MeetingJoinRejected).retryAfterMs).toBeUndefined();
  });

  it("refuses links the bot cannot open", async () => {
    expect(
      parseVexaMeeting("https://meet.google.com/abc-defg-hij?authuser=1", "google_meet"),
    ).toEqual({
      platform: "google_meet",
      nativeMeetingId: "abc-defg-hij",
    });
    expect(() => parseVexaMeeting("https://meet.google.com/lookup/abcdef", "google_meet")).toThrow(
      MeetingJoinRejected,
    );
    expect(() => parseVexaMeeting("https://zoom.us/j/123456789", "zoom")).toThrow(
      MeetingJoinRejected,
    );
    await expect(
      provider().join({ ...input, platform: "zoom", meetingUrl: "https://zoom.us/j/1" }, signal),
    ).rejects.toBeInstanceOf(MeetingJoinRejected);
  });

  it("reads the recording of a bot that already left when asked to leave", async () => {
    const emulator = new VexaEmulator();
    const vexa = provider(emulator);
    const joined = await vexa.join(input, signal);
    emulator.meetings[0]!.status = "completed";
    emulator.meetings[0]!.end_time = "2026-11-19T18:30:00";
    expect(await vexa.leave(joined.externalId, signal)).toMatchObject({
      status: "processing",
      recordingId: String(emulator.meetings[0]!.id),
    });
    expect(emulator.requests.filter(({ method }) => method === "DELETE")).toHaveLength(0);
  });

  it("leaves a past meeting alone when a newer one owns the link", async () => {
    const emulator = new VexaEmulator();
    const vexa = provider(emulator);
    const first = await vexa.join(input, signal);
    emulator.meetings[0]!.status = "completed";
    const second = await vexa.join({ ...input, sessionId: "meeting-session-456" }, signal);
    expect(second.externalId).not.toBe(first.externalId);
    expect(await vexa.get(first.externalId, signal)).toMatchObject({
      externalId: first.externalId,
      status: "processing",
    });
    await vexa.leave(first.externalId, signal);
    expect(emulator.meetings.at(-1)?.status).toBe("active");
  });

  it("waits for the transcript while the bot is still stopping", async () => {
    const emulator = new VexaEmulator();
    emulator.stopCompletes = false;
    const vexa = provider(emulator);
    const joined = await vexa.join(input, signal);
    const left = await vexa.leave(joined.externalId, signal);
    expect(left).toMatchObject({ status: "processing" });
    expect(await vexa.requestTranscript(left!.recordingId!, signal)).toEqual({
      id: left!.recordingId,
      ready: false,
    });
    emulator.meetings[0]!.end_time = "2026-11-19T18:30:00";
    expect(await vexa.transcriptReady(left!.recordingId!, signal)).toBe(true);
  });

  it("merges one speaker's consecutive segments and rounds the start", () => {
    expect(vexaTurns(vexaSegments)).toEqual(turns);
    expect(
      vexaTurns([
        { speaker: null, text: "Second", start: 2.5, completed: true },
        { speaker: " ", text: "First", start: 1.0004, completed: true },
        { speaker: "Sam Chen", text: "   ", start: 3, completed: true },
        { speaker: "Sam Chen", text: `${"x".repeat(32_000)} tail`, start: 4, completed: true },
      ]),
    ).toEqual([
      { speaker: "Speaker", startMs: 1000, text: "First Second" },
      { speaker: "Sam Chen", startMs: 4000, text: "x".repeat(32_000) },
      { speaker: "Sam Chen", startMs: 4000, text: "tail" },
    ]);
  });

  it("verifies webhook signatures and translates the meeting they carry", () => {
    const vexa = provider();
    const record = {
      id: 7,
      platform: "google_meet",
      native_meeting_id: NATIVE_MEETING_ID,
      status: "completed",
      title: "rakazo:meeting-session-123",
      end_time: "2026-11-19T18:30:00",
    };
    const delivery = signedVexaEvent({
      event_type: "meeting.completed",
      data: { meeting: record },
    });
    expect(vexa.verifyWebhook(delivery.raw, delivery.headers)).toMatchObject({
      externalId: `google_meet/${NATIVE_MEETING_ID}/7`,
      sessionId: "meeting-session-123",
      status: "processing",
      recordingId: "7",
    });
    const flat = signedVexaEvent({ event: "bot.failed", meeting: { ...record, status: "failed" } });
    expect(vexa.verifyWebhook(flat.raw, flat.headers)).toMatchObject({
      status: "failed",
      error: "join",
    });
    expect(vexa.verifyWebhook(`${delivery.raw} `, delivery.headers)).toBe("invalid");
    const forged = signedVexaEvent(
      { event_type: "meeting.completed", data: { meeting: record } },
      "wrong",
    );
    expect(vexa.verifyWebhook(forged.raw, forged.headers)).toBe("invalid");
    const stale = signedVexaEvent(
      { event_type: "meeting.completed", data: { meeting: record } },
      vexaWebhookSecret,
      Math.floor(Date.now() / 1000) - 11 * 60,
    );
    expect(vexa.verifyWebhook(stale.raw, stale.headers)).toBe("invalid");
    const unknown = signedVexaEvent({ event_type: "meeting.completed", data: { hello: 1 } });
    expect(vexa.verifyWebhook(unknown.raw, unknown.headers)).toBe("ignored");
    expect(provider(new VexaEmulator(), {}).verifyWebhook(delivery.raw, delivery.headers)).toBe(
      "invalid",
    );
    expect(verifyVexaSignature(vexaWebhookSecret, delivery.raw, new Headers(), Date.now())).toBe(
      false,
    );
  });

  it("reads its settings and rejects insecure or incomplete ones", () => {
    const configured = configuredVexaMeeting({
      MEETING_API_KEY: VEXA_API_KEY,
      MEETING_VEXA_URL: "https://vexa.example.test/",
      MEETING_VEXA_LANGUAGE: "es",
    });
    expect(configured.meeting.describe().id).toBe("vexa");
    expect(() => configuredVexaMeeting({ MEETING_API_KEY: VEXA_API_KEY })).toThrow(
      "server URL and API key",
    );
    expect(() =>
      configuredVexaMeeting({
        MEETING_API_KEY: VEXA_API_KEY,
        MEETING_VEXA_URL: "http://vexa.internal:8056",
        NODE_ENV: "production",
      }),
    ).toThrow("https origin");
    expect(
      configuredVexaMeeting({
        MEETING_API_KEY: VEXA_API_KEY,
        MEETING_VEXA_URL: "http://vexa.internal:8056",
        NODE_ENV: "development",
      }).meeting.describe().id,
    ).toBe("vexa");
  });
});
