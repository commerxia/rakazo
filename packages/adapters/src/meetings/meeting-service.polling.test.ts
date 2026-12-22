import type { BackgroundJob, MeetingObservation, MeetingProvider } from "@rakazo/adapter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MeetingService } from "./meeting-service.js";

/**
 * The reconcile loop with and without a provider that polls, over an in-memory stand-in for
 * the one meeting session row and the job table. The full flow runs in the PostgreSQL test.
 */

const MINUTE = 60_000;
const NOW = new Date("2026-11-19T19:00:00.000Z");
const signal = new AbortController().signal;

type Row = Record<string, unknown> & { id: string; status: string; externalId: string | null };

function fixture(providerId: string, polls: boolean, row: Partial<Row> = {}) {
  const session: Row = {
    id: "session-1",
    provider: providerId,
    externalId: "google_meet/abc-defg-hij/41",
    status: "joined",
    spaceId: "space-1",
    userId: "user-1",
    botId: "bot-1",
    meetingUrl: null,
    requestedAt: new Date(NOW.getTime() - 10 * MINUTE),
    receivedAt: new Date(NOW.getTime() - 5 * MINUTE),
    closedAt: null,
    recordingId: null,
    transcriptId: null,
    error: null,
    scheduledFor: null,
    expiresAt: new Date(NOW.getTime() + 60 * MINUTE),
    ...row,
  };
  const jobs: BackgroundJob[] = [];
  const tx = {
    $queryRaw: async () => [],
    meetingSession: {
      // A snapshot, as Prisma returns one: the update below must not change the row read.
      findUnique: async ({ where }: { where: { id: string } }) =>
        where.id === session.id ? { ...session } : null,
      update: async ({ data }: { data: Record<string, unknown> }) => Object.assign(session, data),
    },
  };
  const prisma = { $transaction: async (fn: (tx: unknown) => unknown) => fn(tx) };
  const get = vi.fn<MeetingProvider["get"]>();
  const provider = {
    describe: () => ({
      id: providerId,
      contractVersion: "1",
      adapterVersion: "1",
      capabilities: { platforms: ["google_meet"] as const, ...(polls ? { polls } : {}) },
    }),
    get,
  } as unknown as MeetingProvider;
  const service = new MeetingService({
    prisma: prisma as never,
    provider,
    jobs: {
      enqueueIn: async (_tx: unknown, job: BackgroundJob) => void jobs.push(job),
      enqueue: async (job: BackgroundJob) => void jobs.push(job),
      cancel: async () => {},
    } as never,
    events: {} as never,
  }) as unknown as {
    reconcile(row: Row, signal: AbortSignal): Promise<void>;
    observe(id: string, event: MeetingObservation): Promise<string[]>;
  };
  return { service, session, jobs, get };
}

function observation(status: MeetingObservation["status"], recordingId?: string) {
  return {
    externalId: "google_meet/abc-defg-hij/41",
    status,
    occurredAt: new Date(),
    ...(recordingId ? { recordingId } : {}),
  } satisfies MeetingObservation;
}

const actions = (jobs: BackgroundJob[]) =>
  jobs.map((job) => ({ action: (job.payload as { action: string }).action, at: job.availableAt }));

describe("meeting reconcile scheduling", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps asking a polling provider every four minutes while the bot is in the call", async () => {
    const { service, session, jobs, get } = fixture("vexa", true);
    get.mockResolvedValueOnce(observation("joined"));
    await service.reconcile(session, signal);
    expect(get).toHaveBeenCalledWith(session.externalId, signal);
    expect(session.status).toBe("joined");
    expect(actions(jobs)).toEqual([
      { action: "reconcile", at: new Date(NOW.getTime() + 4 * MINUTE) },
    ]);
  });

  it("treats a polled recording as the end of the call and queues the import", async () => {
    const { service, session, jobs, get } = fixture("vexa", true);
    get.mockResolvedValueOnce(observation("processing", "41"));
    await service.reconcile(session, signal);
    expect(session).toMatchObject({ status: "processing", recordingId: "41", closedAt: NOW });
    expect(actions(jobs).map(({ action }) => action)).toEqual(["transcript"]);
  });

  it("asks a polling provider about a waiting bot again after admission", async () => {
    const { service, jobs } = fixture("vexa", true, { status: "waiting" });
    await service.observe("session-1", observation("joined"));
    expect(actions(jobs)).toEqual([
      { action: "reconcile", at: new Date(NOW.getTime() + 4 * MINUTE) },
    ]);
  });

  it("stops polling once the session is closed", async () => {
    const { service, session, jobs, get } = fixture("vexa", true, {
      status: "processing",
      closedAt: NOW,
      recordingId: "41",
    });
    get.mockResolvedValueOnce(observation("processing", "41"));
    await service.reconcile(session, signal);
    expect(actions(jobs).map(({ action }) => action)).not.toContain("reconcile");
  });

  it("leaves a webhook provider's joined session alone", async () => {
    const { service, session, jobs, get } = fixture("recall", false);
    await service.reconcile(session, signal);
    expect(get).not.toHaveBeenCalled();
    await service.observe("session-1", observation("joined"));
    expect(jobs).toEqual([]);
  });

  it("still reconciles a webhook provider's join once, as before", async () => {
    const { service, jobs } = fixture("recall", false, {
      externalId: null,
      status: "joining",
      receivedAt: null,
    });
    await service.observe("session-1", observation("waiting"));
    expect(actions(jobs).map(({ action }) => action)).toEqual(["reconcile", "expire"]);
    jobs.length = 0;
    await service.observe("session-1", observation("waiting"));
    expect(jobs).toEqual([]);
  });
});
