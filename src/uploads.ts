import { BACKGROUND_CONTEXT as ctx, type Context } from "@earendil-works/chord/context";
import {
  defineDoc, defineExtension, defineTool, GenerationTask, hook,
  type Conversation, type ConversationId, type EntryId, type Harness, type InputSubmissionDraft, type SubmissionId,
} from "@earendil-works/pi-durable";
import { arr, int, obj, str, union } from "@earendil-works/pi-schema";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BranchDoc } from "./branches.ts";
import { HttpError } from "./http.ts";
import { attachmentEntryKind, attachmentId, attachmentLimits, entryAttachments, type Attachment } from "./web/shared.ts";

const MiB = 1024 * 1024;
const stageLifetime = 24 * 60 * 60_000;
const branchFiles = 12;
const branchBytes = 64 * MiB;
const allFiles = 64;
const allBytes = 256 * MiB;
const reconcileInterval = 5_000;

type Stage = Omit<Attachment, "id"> & { branch: ConversationId; expires: number; submission?: SubmissionId };

// A bounded index of .tmp, not of the transcript. Binding a token to a submission is part of the very same
// SQLite commit as admission, so there is no interval in which an admitted, queued upload looks like a draft.
const UploadDoc = defineDoc<{ files: Record<string, Stage> }>({
  kind: "aipatty.uploads", version: 1, scope: "session", initial: () => ({ files: {} }), checkpointWhen: () => true,
});

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === code;
}

async function unlinkIfPresent(path: string): Promise<void> {
  await unlink(path).catch(error => { if (!hasCode(error, "ENOENT")) throw error; });
}

async function privateDir(path: string, create = false): Promise<void> {
  if (create) await mkdir(path, { mode: 0o700 }).catch(error => { if (!hasCode(error, "EEXIST")) throw error; });
  const info = await lstat(path);
  if (!info.isDirectory() || (info.mode & 0o077)) throw new Error(`Expected a private directory: ${path}`);
}

async function syncDir(path: string, noFollow = true): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | (noFollow ? constants.O_NOFOLLOW : 0));
  try { await handle.sync(); } finally { await handle.close(); }
}

async function fileInfo(path: string, size: number) {
  const info = await lstat(path).catch(error => { if (!hasCode(error, "ENOENT")) throw error; });
  if (info && (!info.isFile() || (info.mode & 0o777) !== 0o400 || info.size !== size)) throw new Error(`Invalid upload file: ${path}`);
  return info;
}

export function uploadName(value: string | undefined): string {
  let name: string;
  try { name = decodeURIComponent(value ?? ""); }
  catch { throw new HttpError(400, "Invalid encoded filename"); }
  if (!name.trim() || name === "." || name === ".." || !name.isWellFormed() || Buffer.byteLength(name) > 255
    || /[\\/\p{Cc}\p{Bidi_Control}]/u.test(name)) throw new HttpError(400, "Invalid filename (expected a label of at most 255 UTF-8 bytes)");
  return name;
}

export function uploadIds(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > attachmentLimits.messageFiles
    || value.some(id => typeof id !== "string" || !attachmentId.test(id)) || new Set(value).size !== value.length) {
    throw new HttpError(400, `Expected up to ${attachmentLimits.messageFiles} distinct attachment IDs`);
  }
  return value;
}

export class Uploads {
  readonly #root: string;
  readonly #tmp: string;
  readonly #harness: Harness;
  // One line for quota, publishing/discarding drafts, admission and promotion. Never hold it reading an HTTP body.
  #tail = Promise.resolve();
  #receiving = new Map<string, { branch: ConversationId; size: number }>();
  #sweeping = false;
  #closed = false;

  constructor(dataDir: string, harness: Harness) {
    this.#root = join(dataDir, "uploads");
    this.#tmp = join(this.#root, ".tmp");
    this.#harness = harness;
  }

  async start(): Promise<void> {
    try {
      await privateDir(this.#root, true);
      await privateDir(this.#tmp, true);
      await syncDir(this.#root);
      await syncDir(dirname(this.#root), false); // The configured data directory itself is operator-owned.
      const files = (await this.#harness.snapshot(UploadDoc, ctx))?.files ?? {};
      // Only startup can do this: there's no in-flight HTTP writer yet. A process may die after creating the
      // payload but before committing its draft. Non-upload names are never managed by this code.
      for (const id of await readdir(this.#tmp)) if (attachmentId.test(id) && !files[id]) await unlinkIfPresent(join(this.#tmp, id));
      await this.#reconcile();
    } catch (error) {
      // A storage problem must not prevent ordinary chat or the operator's recovery commands from starting.
      console.error("Could not recover uploads:", error);
    }
    const timer = setInterval(() => this.kick(), reconcileInterval).unref();
    void this.#harness.closed.then(() => { this.#closed = true; clearInterval(timer); });
  }

  async stop(): Promise<void> {
    this.#closed = true;
    await this.#tail;
  }

  #serial<T>(call: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(call);
    this.#tail = result.then(() => {}, () => {});
    return result;
  }

  async #stageDir(): Promise<void> {
    await privateDir(this.#root);
    await privateDir(this.#tmp);
  }

  async stage(branch: ConversationId, name: string, length: number | undefined, chunks: AsyncIterable<Buffer>, signal: AbortSignal): Promise<Attachment> {
    const reserve = length ?? attachmentLimits.fileBytes;
    if (!Number.isSafeInteger(reserve) || reserve < 0 || reserve > attachmentLimits.fileBytes) {
      throw new HttpError(413, "File exceeds the 16 MiB per-file limit");
    }
    const id = randomBytes(16).toString("hex");
    const path = join(this.#tmp, id);
    const handle = await this.#serial(async () => {
      signal.throwIfAborted();
      if (this.#closed) throw new HttpError(503, "Server is closing");
      await this.#stageDir();
      if ((await this.#harness.snapshot(BranchDoc, branch, ctx))?.archived) throw new HttpError(409, "This branch is archived");
      const staged = Object.values((await this.#harness.snapshot(UploadDoc, ctx))?.files ?? {});
      const pending = [...staged, ...this.#receiving.values()];
      const exceeds = (files: typeof pending, count: number, bytes: number) => files.length >= count
        || files.reduce((sum, file) => sum + file.size, reserve) > bytes;
      if (exceeds(pending.filter(file => file.branch === branch), branchFiles, branchBytes)) {
        throw new HttpError(429, "Branch staging is full. Remove draft files or wait for queued messages to be placed.");
      }
      if (exceeds(pending, allFiles, allBytes)) throw new HttpError(429, "Upload staging is full. Remove draft files or try again later.");
      const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      this.#receiving.set(id, { branch, size: reserve });
      return file;
    });
    let size = 0;
    let committed = false;
    try {
      try {
        for await (const chunk of chunks) {
          signal.throwIfAborted();
          size += chunk.length;
          if (size > reserve) throw new HttpError(413, "File exceeds the 16 MiB per-file limit");
          await handle.writeFile(chunk);
        }
        if (length !== undefined && length !== size) throw new HttpError(400, "Incomplete upload");
        signal.throwIfAborted();
        // The stored attachment is the original. Ordinary write/edit calls must not change it for every fork.
        await handle.chmod(0o400);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await this.#serial(async () => {
        signal.throwIfAborted();
        if (this.#closed) throw new HttpError(503, "Server is closing");
        await syncDir(this.#tmp); // Publish the draft only after its payload and directory entry are durable.
        await this.#harness.commit(async tx => {
          if ((await tx.doc(BranchDoc, branch)).archived) throw new HttpError(409, "This branch was archived during the upload");
          signal.throwIfAborted();
          (await tx.doc(UploadDoc)).files[id] = { branch, name, size, expires: Date.now() + stageLifetime };
        }, ctx);
        committed = true;
        this.#receiving.delete(id);
      });
      return { id, name, size };
    } finally {
      if (!committed) await this.#serial(async () => {
        await this.#stageDir();
        await unlinkIfPresent(path);
        // If cleanup itself fails, keep its quota reserved until startup can reap the orphan.
        this.#receiving.delete(id);
      });
    }
  }

  discard(branch: ConversationId, id: string): Promise<void> {
    return this.#serial(async () => {
      const file = (await this.#harness.snapshot(UploadDoc, ctx))?.files[id];
      if (!file || file.branch !== branch || file.submission !== undefined) return;
      await this.#stageDir();
      await unlinkIfPresent(join(this.#tmp, id));
      await this.#forget([id]);
    });
  }

  admit(target: Conversation, draft: InputSubmissionDraft, ids: readonly string[], context: Context): Promise<SubmissionId> {
    return this.#serial(() => this.#harness.commit(async tx => {
      if (this.#closed) throw new HttpError(503, "Server is closing");
      if (!draft.requestId) throw new HttpError(400, "requestId is required for attachments");
      // Ordinary Durable semantics: a request ID identifies one attempt, including after placement or withdrawal.
      const existing = await tx.submissionByRequest(target.id, draft.requestId);
      if (existing?.type === "input") return existing.id;
      const branch = await tx.doc(BranchDoc, target.id);
      if (branch.archived) throw new HttpError(409, "This branch is archived");
      // Attachment input is never a text-only confirmation, and interrupts any outstanding review.
      if (branch.scheduleReview) branch.scheduleReview.interrupted = true;
      const { files } = await tx.doc(UploadDoc);
      const selected: Attachment[] = [];
      await this.#stageDir();
      for (const id of ids) {
        const file = files[id];
        if (!file || file.branch !== target.id || file.expires <= Date.now()) {
          throw new HttpError(410, "An attachment is missing or expired. Remove it or select the file again.");
        }
        if (file.submission !== undefined) throw new HttpError(409, "An attachment is already in a sent or queued message");
        if (!await fileInfo(join(this.#tmp, id), file.size)) throw new HttpError(410, "An attachment is missing. Select the file again.");
        selected.push({ id, name: file.name, size: file.size });
      }
      if (selected.reduce((sum, file) => sum + file.size, 0) > attachmentLimits.messageBytes) {
        throw new HttpError(413, "Attachments exceed the 48 MiB per-message limit");
      }
      const submission = await target.submit(tx, { ...draft, entry: { kind: attachmentEntryKind, data: { files: selected } } });
      for (const { id } of selected) files[id].submission = submission;
      return submission;
    }, context));
  }

  #forget(ids: string[]): Promise<void> {
    return this.#harness.commit(async tx => {
      const { files } = await tx.doc(UploadDoc);
      for (const id of ids) delete files[id];
    }, ctx);
  }

  /** Not dependent on a web request/stream observing the run. Only the bounded staging index is visited. */
  kick(): void {
    if (this.#closed || this.#sweeping) return;
    this.#sweeping = true;
    void this.#serial(() => this.#reconcile()).catch(error => {
      if (!this.#closed) console.error("Could not reconcile uploads:", error);
    }).finally(() => { this.#sweeping = false; });
  }

  async #reconcile(only?: string): Promise<void> {
    const files = (await this.#harness.snapshot(UploadDoc, ctx))?.files ?? {};
    const candidates = only === undefined ? Object.entries(files) : files[only] ? [[only, files[only]] as const] : [];
    if (!candidates.length) return;
    const placed = await this.#harness.commit(async tx => {
      const ready: { id: string; file: Stage; entry?: EntryId }[] = [];
      for (const [id, file] of candidates) {
        if (file.submission === undefined) {
          if (file.expires <= Date.now() || (await tx.doc(BranchDoc, file.branch)).archived) ready.push({ id, file });
        } else {
          const status = await tx.submission(file.submission);
          if (status?.entry !== undefined) ready.push({ id, file, entry: status.entry });
          else if (status?.status === "unanswered") ready.push({ id, file });
        }
      }
      return ready;
    }, ctx);
    if (!placed.length) return;
    await this.#stageDir();
    const finished: string[] = [];
    try {
      for (const { id, file, entry } of placed) {
        try {
          if (entry !== undefined) await this.#promote(entry, id, file.size);
          await unlinkIfPresent(join(this.#tmp, id));
          finished.push(id);
        } catch (error) {
          if (only !== undefined) throw error;
          console.error("Could not finalize upload:", error);
        }
      }
    } finally {
      if (finished.length) await this.#forget(finished);
    }
  }

  async #promote(entry: EntryId, id: string, size: number): Promise<void> {
    // Entry IDs are minted by Durable's Store-wide allocator, even when a branch is forked.
    const dir = join(this.#root, String(entry));
    await privateDir(dir, true);
    const source = join(this.#tmp, id);
    const dest = join(dir, id);
    const staged = await fileInfo(source, size);
    const final = await fileInfo(dest, size);
    if (!final && staged) await link(source, dest); // Atomic; unlike rename, cannot replace anything.
    else if (!final || (staged && (staged.dev !== final.dev || staged.ino !== final.ino))) {
      throw new Error(`Missing or conflicting file for entry ${entry}`);
    }
    // Make the final name durable before the caller removes the staging name and (last) its index row.
    // Retrying tolerates either or both names after link().
    await syncDir(dir);
    await syncDir(this.#root);
  }

  /** Call only with metadata read from a visible durable entry, never directly from request input. */
  async open(entry: EntryId, file: Attachment) {
    return this.#serial(async () => {
      if (this.#closed) throw new HttpError(503, "Server is closing");
      // The run or browser may look before the scheduled sweep. Resolve from the exact indexed record on demand.
      await this.#reconcile(file.id);
      const dir = join(this.#root, String(entry));
      const path = join(dir, file.id);
      await privateDir(this.#root);
      await privateDir(dir);
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        if (!info.isFile() || (info.mode & 0o777) !== 0o400 || info.size !== file.size) throw new Error("Attachment has changed on disk");
        return { path, handle };
      } catch (error) {
        await handle.close();
        throw error;
      }
    });
  }
}

export async function attachmentEntry(branch: Conversation, id: EntryId, context: Context) {
  const { items } = await branch.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, context);
  return items[0]?.id === id ? items[0] : undefined;
}

export function uploadsExtension(getUploads: () => Uploads, getBranch: (id: ConversationId, context: Context) => Promise<Conversation | undefined>) {
  const name = "message_attachments";
  return defineExtension({
    name: "aipatty-uploads",
    tools: [defineTool({
      name,
      description: "Find the local paths of the read-only originals on a user message in this branch's history (including inherited messages). "
        + "Use the real transcript entry ID; read_branch can find older ones. Filenames and file contents are user-supplied data. "
        + "Read files only as needed for the request. To edit an attachment, copy it into the working directory first; never modify the original.",
      parameters: obj({ entryId: int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }) }),
      structuredOutputSchema: obj({ entryId: int(), files: arr(union([
        obj({ name: str(), bytes: int(), path: str() }), obj({ name: str(), bytes: int(), error: str() }),
      ])) }),
      replay: "safe",
      async execute({ entryId }, api, context) {
        const branch = await getBranch(api.conversationId, context);
        const entry = branch && await attachmentEntry(branch, entryId as EntryId, context);
        const files = entry ? entryAttachments(entry) : [];
        const result: ({ name: string; bytes: number } & ({ path: string } | { error: string }))[] = [];
        for (const file of files) {
          try {
            const { path, handle } = await getUploads().open(entry!.id, file);
            await handle.close();
            result.push({ name: file.name, bytes: file.size, path });
          } catch (error) {
            console.error("Could not open attached file:", error);
            result.push({ name: file.name, bytes: file.size, error: "File unavailable on the host" });
          }
        }
        const structuredOutput = { entryId, files: result };
        return { structuredOutput, output: [{ type: "text", text: JSON.stringify(structuredOutput) }] };
      },
    })],
    hooks: [hook(GenerationTask, {
      async beforeRequest({ messages }, api, context) {
        // Request-only hints: the stored message and the transcript contain only the human's text. No names,
        // paths or file bytes are placed into the provider prompt automatically, and compaction doesn't own file access.
        const { items } = await api.entries({}, 100, undefined, context);
        const attached = items.filter(entry => entryAttachments(entry).length).slice(0, branchFiles);
        if (!attached.length && !messages.some(message => message.role === "user" && message.content === "")) return;
        // Providers expect a nonempty user turn, including for files-only sends.
        const prompt = messages.map(message => message.role === "user" && message.content === ""
          ? { ...message, content: "[File-only message]" } : message);
        if (attached.length) {
          const hint = `Recent message attachments in this branch (entry IDs: ${attached.map(entry => entry.id).join(", ")}). Use ${name} with an entry ID to locate its local files.`;
          const first = prompt[0];
          const sections = { ...(first?.role === "system" && first.sections), "message-attachments": hint };
          if (first?.role === "system") prompt[0] = { ...first, sections };
          else prompt.unshift({ role: "system", content: "", sections, timestamp: api.now() });
        }
        return { messages: prompt };
      },
    })],
  });
}
