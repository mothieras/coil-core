import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import type { SessionEvent } from "../types.js";
import type { AsyncWorkResultState } from "../../async/asyncWorkInbox.js";
import { writeAtomic } from "../../state/atomicFile.js";

type ContextRef = { slot: 0 | 1; digest: string; bytes?: number };
type JournalHeader = { type: "session_journal"; version: 1; sessionId: string; legacy: boolean };
type Checkpoint = {
  type: "checkpoint";
  sequence: number;
  eventsDigest: string;
  context: ContextRef;
  awaitingModel: boolean;
  digest: string;
};

type JournalRecovery = {
  events: SessionEvent[];
  messages: Message[];
  awaitingModel: boolean;
  asyncResults: AsyncWorkResultState[];
};

const JOURNAL = "events.jsonl";
const HEADER_TYPE = "session_journal";
const LEGACY_FILES = [
  "session.json",
  "conversation.json",
  "lead-messages.json",
  "snapshot.json",
  JOURNAL,
];

const writers = new Map<string, Promise<void>>();

export class SessionJournal {
  private boundary: Buffer = Buffer.alloc(0);
  private legacyLog: Buffer | undefined;
  private retry: Buffer | undefined;
  private contextBody: Buffer | undefined;
  private tail: Buffer | undefined;

  /** Serialize the entire transaction, including derived publication. Readers never take the lock. */
  async exclusive(write: () => Promise<void>): Promise<void> {
    if (this.offset === 0) await fs.mkdir(this.directory, { recursive: true });
    const key = await fs.realpath(this.directory);
    const previous = writers.get(key) ?? Promise.resolve();
    const operation = previous.then(write);
    const next = operation.catch(() => {});
    writers.set(key, next);
    try {
      await operation;
    } finally {
      if (writers.get(key) === next) writers.delete(key);
    }
  }

  private readonly file: string;
  private offset = 0;
  private last?: Checkpoint;
  private legacy = false;
  private truncatedPrefix: Buffer | undefined;
  discardedBytes = 0;

  constructor(
    private readonly directory: string,
    private readonly sessionId: string,
  ) {
    this.file = path.join(directory, JOURNAL);
  }

  async load(): Promise<JournalRecovery | undefined> {
    const bytes = await readIfPresent(this.file);
    const headerEnd = bytes?.indexOf(10) ?? -1;
    const first = bytes && headerEnd >= 0 ? parseLine(bytes.subarray(0, headerEnd)) : null;
    if (!bytes || first?.type !== HEADER_TYPE) {
      if (
        (await readIfPresent(this.contextPath(0))) ||
        (await readIfPresent(this.contextPath(1)))
      ) {
        throw this.corrupt("journal header missing");
      }
      this.legacy = true;
      this.legacyLog = bytes;
      return undefined;
    }
    const header = first as Partial<JournalHeader>;
    if (
      header.version !== 1 ||
      header.sessionId !== this.sessionId ||
      typeof header.legacy !== "boolean"
    ) {
      throw this.corrupt("unsupported or invalid journal header");
    }

    this.offset = headerEnd + 1;
    this.boundary = Buffer.from(bytes.subarray(0, this.offset));
    const events: SessionEvent[] = [];
    let batch: SessionEvent[] = [];
    let start = this.offset;
    // A complete line outside a confirmed batch is still checked for framing.
    for (let end = bytes.indexOf(10, start); end >= 0; end = bytes.indexOf(10, start)) {
      const record = parseLine(bytes.subarray(start, end));
      if (record?.type === "checkpoint") {
        const digest = hash(bytes.subarray(this.offset, start));
        const checkpoint = this.parseCheckpoint(record, digest);
        for (const event of batch) events.push(event);
        batch = [];
        this.last = checkpoint;
        this.boundary = Buffer.from(bytes.subarray(start, end + 1));
        this.offset = end + 1;
      } else {
        if (
          typeof record?.type !== "string" ||
          typeof record.id !== "string" ||
          typeof record.timestamp !== "string" ||
          record.sessionId !== this.sessionId
        ) {
          throw this.corrupt(`invalid event at byte ${start}`);
        }
        batch.push(record as unknown as SessionEvent);
      }
      start = end + 1;
    }
    this.discardedBytes = bytes.length - this.offset;
    if (this.discardedBytes > 0) {
      this.truncatedPrefix = bytes.subarray(0, this.offset);
      this.tail = bytes.subarray(this.offset);
    }

    if (!this.last) {
      // An upgrade can be interrupted after installing the header and before
      // its first checkpoint. The original legacy caches are still intact.
      if (header.legacy) return undefined;
      throw this.corrupt("no complete checkpoint");
    }

    const ref = this.last.context;
    const slot = await readIfPresent(this.contextPath(ref.slot));
    const body = slot?.subarray(0, ref.bytes);
    if (
      !body ||
      (ref.bytes !== undefined && body.length !== ref.bytes) ||
      hash(body) !== ref.digest
    ) {
      throw this.corrupt("checkpoint context is missing or damaged");
    }
    let messages: unknown;
    try {
      if (ref.bytes === undefined) {
        messages = JSON.parse(body.toString("utf8"));
      } else {
        // Only the verified prefix is committed. A crash can leave extra bytes.
        const lines = body.toString("utf8").trimEnd().split("\n");
        messages = {
          version: 1,
          asyncResults: JSON.parse(lines.shift()!),
          messages: lines.map((line) => JSON.parse(line)),
        };
        if (slot?.length === ref.bytes) this.contextBody = body;
      }
    } catch {
      throw this.corrupt("invalid checkpoint context");
    }
    // Earlier version-1 contexts contain only the pi-ai message array.
    let asyncResults: AsyncWorkResultState[] = [];
    if (!Array.isArray(messages)) {
      const context = messages as {
        version?: unknown;
        messages?: unknown;
        asyncResults?: unknown;
      } | null;
      if (
        context?.version !== 1 ||
        !Array.isArray(context.messages) ||
        !validAsyncResults(context.asyncResults)
      )
        throw this.corrupt("invalid checkpoint context");
      asyncResults = context.asyncResults;
      messages = context.messages;
    }
    return {
      events,
      messages: messages as Message[],
      awaitingModel: this.last.awaitingModel,
      asyncResults,
    };
  }

  async commit(
    events: readonly SessionEvent[],
    messages: readonly Message[],
    awaitingModel: boolean,
    asyncResults: readonly AsyncWorkResultState[] = [],
  ): Promise<void> {
    if (this.offset === 0) await this.initialize();
    const previous = this.last;
    // A checkpoint names a byte prefix of a private JSONL slot. Append only
    // complete new messages. Rewrites (e.g. compaction) rotate to the other slot.
    const body = Buffer.from(
      [JSON.stringify(asyncResults), ...messages.map((message) => JSON.stringify(message))].join(
        "\n",
      ) + "\n",
    );
    const digest = hash(body);
    const extend =
      this.contextBody && body.subarray(0, this.contextBody.length).equals(this.contextBody);
    const context: ContextRef = {
      slot: extend ? previous!.context.slot : previous?.context.slot === 0 ? 1 : 0,
      digest,
      bytes: body.length,
    };
    const rows = events.map((event) => `${JSON.stringify(event)}\n`).join("");
    const checkpointData = {
      type: "checkpoint",
      sequence: (previous?.sequence ?? 0) + 1,
      eventsDigest: hash(rows),
      context,
      awaitingModel,
    } as const;
    const checkpoint: Checkpoint = { ...checkpointData, digest: checkpointDigest(checkpointData) };
    const encoded = Buffer.from(`${rows}${JSON.stringify(checkpoint)}\n`);
    // No slot, archive or cache write until both the generation and the
    // exact suffix (an observed torn tail or our own retry) are verified.
    const matched = await this.verifyBoundary(encoded);
    const saved = extend ? await fs.readFile(this.contextPath(context.slot)) : undefined;
    if (
      saved &&
      this.contextBody &&
      !saved.subarray(0, this.contextBody.length).equals(this.contextBody)
    )
      throw this.corrupt("checkpoint context is missing or damaged");
    if (this.truncatedPrefix) {
      await fs.link(this.file, `${this.file}.partial-${randomUUID()}`);
      await writeAtomic(this.file, this.truncatedPrefix);
      this.truncatedPrefix = undefined;
      this.tail = undefined;
    }

    if (
      events.length === 0 &&
      previous?.context.digest === digest &&
      previous.awaitingModel === awaitingModel
    )
      return;
    if (this.retry && matched === encoded.length) {
      // The append may already be fully committed. Never truncate its context.
      const installed = saved ?? (await fs.readFile(this.contextPath(context.slot)));
      if (!installed.subarray(0, body.length).equals(body))
        throw this.corrupt("damaged retry context");
    } else if (saved && this.contextBody) {
      const start = this.contextBody.length;
      if (body.length > start) {
        const file = this.contextPath(context.slot);
        const size = saved.length;
        // An earlier failed append can leave bytes beyond the committed prefix.
        if (size > start) await fs.truncate(file, start);
        await fs.appendFile(file, body.subarray(start), { flush: true });
      }
    } else await writeAtomic(this.contextPath(context.slot), body);
    this.retry = encoded;
    await fs.appendFile(this.file, encoded.subarray(matched), { flush: true });
    this.retry = undefined;
    this.contextBody = body;
    this.boundary = Buffer.from(encoded.subarray(Buffer.byteLength(rows)));
    this.offset += encoded.length;
    this.last = checkpoint;
  }

  private async initialize(): Promise<void> {
    if (this.legacy) {
      const current = await readIfPresent(this.file);
      if (current ? !this.legacyLog?.equals(current) : this.legacyLog)
        throw this.corrupt("legacy journal changed");
      const archive = path.join(this.directory, `legacy-${randomUUID()}`);
      await fs.mkdir(archive, { mode: 0o700 });
      for (const file of LEGACY_FILES) {
        try {
          await fs.link(path.join(this.directory, file), path.join(archive, file));
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
      }
    } else if (await readIfPresent(this.file)) {
      throw new Error(`Session ${this.sessionId} already has an event log`);
    }
    const header: JournalHeader = {
      type: HEADER_TYPE,
      version: 1,
      sessionId: this.sessionId,
      legacy: this.legacy,
    };
    const bytes = Buffer.from(`${JSON.stringify(header)}\n`);
    await writeAtomic(this.file, bytes);
    this.offset = bytes.length;
    this.boundary = bytes;
  }

  private async verifyBoundary(bytes: Buffer): Promise<number> {
    const file = await fs.open(this.file, "r");
    try {
      const extra = (await file.stat()).size - this.offset;
      const allowed = this.tail ?? (this.retry?.equals(bytes) ? bytes : Buffer.alloc(0));
      if (extra < 0 || extra > allowed.length || (this.tail && extra !== this.tail.length))
        throw this.corrupt("unexpected bytes after the last checkpoint");
      const expected = Buffer.concat([this.boundary, allowed.subarray(0, extra)]);
      const actual = Buffer.alloc(expected.length);
      let read = 0;
      while (read < actual.length) {
        const part = await file.read(
          actual,
          read,
          actual.length - read,
          this.offset - this.boundary.length + read,
        );
        if (!part.bytesRead) throw this.corrupt("incomplete append prefix");
        read += part.bytesRead;
      }
      if (!actual.equals(expected))
        throw this.corrupt("unexpected bytes after the last checkpoint");
      return this.tail ? 0 : extra;
    } finally {
      await file.close();
    }
  }

  private parseCheckpoint(record: Record<string, unknown>, digest: string): Checkpoint {
    const checkpoint = record as Partial<Checkpoint>;
    const context = checkpoint.context;
    if (
      checkpoint.sequence !== (this.last?.sequence ?? 0) + 1 ||
      checkpoint.eventsDigest !== digest ||
      typeof checkpoint.awaitingModel !== "boolean" ||
      (context?.slot !== 0 && context?.slot !== 1) ||
      (context.bytes !== undefined &&
        (!Number.isSafeInteger(context.bytes) || context.bytes < 1)) ||
      typeof context.digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(context.digest) ||
      checkpoint.digest !== checkpointDigest(checkpoint as Checkpoint)
    ) {
      throw this.corrupt(`invalid checkpoint after byte ${this.offset}`);
    }
    return checkpoint as Checkpoint;
  }

  private contextPath(slot: 0 | 1): string {
    return path.join(this.directory, `lead-checkpoint-${slot}.json`);
  }

  private corrupt(reason: string): Error {
    return new Error(`Cannot recover session ${this.sessionId} from ${JOURNAL}: ${reason}`);
  }
}

function validAsyncResults(value: unknown): value is AsyncWorkResultState[] {
  if (!Array.isArray(value)) return false;
  const identities = new Set<string>();
  return value.every((result: unknown) => {
    if (!result || typeof result !== "object") return false;
    const entry = result as Partial<AsyncWorkResultState>;
    const notification = entry.notification;
    if (
      typeof entry.delivered !== "boolean" ||
      typeof entry.suppressed !== "boolean" ||
      !notification ||
      typeof notification !== "object" ||
      typeof notification.id !== "string" ||
      typeof notification.result !== "string" ||
      (notification.kind !== "background" && notification.kind !== "subagent") ||
      !["completed", "error", "interrupted", "timeout"].includes(notification.status) ||
      (notification.ownerRunId !== undefined && typeof notification.ownerRunId !== "string") ||
      (notification.taskId !== undefined && typeof notification.taskId !== "string")
    )
      return false;
    const identity = `${notification.kind}:${notification.id}`;
    if (identities.has(identity)) return false;
    identities.add(identity);
    return true;
  });
}

/** Low-level legacy appenders must not write unframed data into a checkpoint journal. */
export async function hasJournalHeader(file: string): Promise<boolean> {
  try {
    const handle = await fs.open(file, "r");
    try {
      const marker = Buffer.from(`{"type":"${HEADER_TYPE}"`);
      const prefix = Buffer.alloc(marker.length);
      const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
      return bytesRead === marker.length && prefix.equals(marker);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
    return false;
  }
}

function parseLine(line: Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line.toString("utf8"));
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function hash(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function checkpointDigest(checkpoint: Omit<Checkpoint, "digest">): string {
  return hash(
    JSON.stringify([
      checkpoint.sequence,
      checkpoint.eventsDigest,
      checkpoint.context.slot,
      checkpoint.context.digest,
      checkpoint.awaitingModel,
      ...(checkpoint.context.bytes === undefined ? [] : [checkpoint.context.bytes]),
    ]),
  );
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

async function readIfPresent(file: string): Promise<Buffer | undefined> {
  try {
    return await fs.readFile(file);
  } catch (error) {
    if (!isMissing(error)) throw error;
    return undefined;
  }
}
