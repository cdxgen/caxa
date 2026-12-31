#!/usr/bin/env node

import { createHash, randomBytes } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  readFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import * as fsp from "node:fs/promises";
import { arch, availableParallelism, platform } from "node:os";
import path from "node:path";
import type { Transform } from "node:stream";
import url from "node:url";
import stream from "node:stream/promises";
import { parseArgs } from "node:util";
import {
  constants as zlibConstants,
  createGzip,
  createZstdCompress,
} from "node:zlib";
import * as archiverModule from "archiver";
import process from "node:process";
import { spawn } from "node:child_process";
import { Worker } from "node:worker_threads";
import { build } from "@cdxgen/cdx-purl";
import { compileWithBun, findBun, validateBunBuildArgs } from "./bun.mjs";
import type { BunInfo, BunMode, CompiledBun } from "./bun.mjs";

const archiveSeparator = "\nCAXACAXACAXA\n";
const trailerMagic = "CAXAIDX1";
const trailerSize = 32;
const trailerMagic2 = "CAXAIDX2";
const trailer2Size = 48;
const indexEntrySize = 24;

// Payload formats: v1 is the single compressed stream of caxa <= 4.0; v2 cuts
// the tar into frames that end on entry boundaries, described by an index the
// runtime stub uses to decode and extract frames in parallel.
type PayloadFormat = "v1" | "v2";

// Payloads are write-once/read-many, so we favour aggressive compression at
// build time. Level 19 with long-distance matching yields substantially smaller
// payloads for node_modules trees (many near-duplicate files) with no cost to
// extraction speed. The environment variable escape hatch keeps builds tunable.
function zstdCompressOptions() {
  const level = Number.parseInt(process.env.CAXA_ZSTD_LEVEL ?? "", 10);
  return {
    params: {
      [zlibConstants.ZSTD_c_compressionLevel]:
        Number.isFinite(level) && level > 0 ? level : 19,
      [zlibConstants.ZSTD_c_enableLongDistanceMatching]: 1,
    },
  };
}

// Node's bundled zstd accepts ZSTD_c_nbWorkers but does not compress on more
// than one core with it (measured on node v26.8.2: 4 workers buy ~8% wall time
// for 50% more CPU and an 18% larger payload; 14 workers are slower than one).
// Payloads are therefore cut into frames at tar entry boundaries and compressed
// on worker_threads. Frame boundaries follow the tar stream and the frame size
// alone — never worker scheduling — so payload bytes stay identical across
// repeat builds and worker counts, as the content-addressed identifier
// requires.
const DEFAULT_ZSTD_FRAME_BYTES = 8 * 1024 * 1024;
const MIN_ZSTD_FRAME_BYTES = 64 * 1024;
// Must match MAX_FRAME_UNCOMPRESSED in stubs/src/main.rs: the stub rejects
// larger frames, so building one would produce a binary that cannot start.
const MAX_ZSTD_FRAME_BYTES = 512 * 1024 * 1024;

function zstdFrameBytes(): number {
  const requested = Number.parseInt(process.env.CAXA_ZSTD_FRAME ?? "", 10);
  return Number.isFinite(requested) && requested >= MIN_ZSTD_FRAME_BYTES
    ? requested
    : DEFAULT_ZSTD_FRAME_BYTES;
}

// An aligned frame (a large hot file or a lazy member) longer than this is
// compressed as several zstd frames, its parts, one after another in the same
// index entry, so the stub can decode them on parallel threads. A part costs
// about 1% of compression at this size (4 parts for the ~120 MB Node binary).
// Concatenated zstd frames are one valid zstd stream, so stubs that predate
// parts decode the entry as before. CAXA_ZSTD_PART=0 keeps every frame whole.
const DEFAULT_ZSTD_PART_BYTES = 32 * 1024 * 1024;

function zstdPartBytes(): number {
  const requested = Number.parseInt(process.env.CAXA_ZSTD_PART ?? "", 10);
  if (requested === 0) {
    return 0;
  }
  if (!Number.isFinite(requested) || requested < LAZY_DATA_ALIGN) {
    return DEFAULT_ZSTD_PART_BYTES;
  }
  return Math.ceil(requested / LAZY_DATA_ALIGN) * LAZY_DATA_ALIGN;
}

// Cuts an aligned frame into parts of equal length, a LAZY_DATA_ALIGN
// multiple, the last one shorter: a function of the frame's length and the
// part size alone, so payload bytes stay deterministic. A frame no longer
// than one part stays whole.
function splitAlignedFrame(frame: Buffer, partBytes: number): Buffer[] {
  if (partBytes === 0 || frame.length <= partBytes) {
    return [frame];
  }
  const count = Math.ceil(frame.length / partBytes);
  const length =
    Math.ceil(frame.length / count / LAZY_DATA_ALIGN) * LAZY_DATA_ALIGN;
  const parts: Buffer[] = [];
  for (let start = 0; start < frame.length; start += length) {
    parts.push(frame.subarray(start, Math.min(start + length, frame.length)));
  }
  return parts;
}

// CAXA_ZSTD_WORKERS=0 disables framing and restores the single-stream payload.
function zstdWorkerCount(): number {
  const requested = Number.parseInt(process.env.CAXA_ZSTD_WORKERS ?? "", 10);
  return Number.isFinite(requested) && requested >= 0
    ? requested
    : availableParallelism();
}

interface FrameResult {
  seq: number;
  buf?: ArrayBuffer;
  error?: string;
}

interface FrameJob {
  seq: number;
  buffer: ArrayBuffer;
  resolve: (compressed: ArrayBuffer) => void;
  reject: (error: Error) => void;
}

// Fixed pool of workers; every job is one independent zstd frame.
function createZstdFramePool(workers: number, params: Record<number, number>) {
  const workerSource = `
    const { parentPort } = require("node:worker_threads");
    const { zstdCompressSync } = require("node:zlib");
    parentPort.on("message", ({ seq, buf, params }) => {
      try {
        const compressed = zstdCompressSync(Buffer.from(buf), { params });
        const out = compressed.buffer.slice(
          compressed.byteOffset,
          compressed.byteOffset + compressed.byteLength,
        );
        parentPort.postMessage({ seq, buf: out }, [out]);
      } catch (error) {
        parentPort.postMessage({ seq, error: error?.message ?? String(error) });
      }
    });
  `;
  const idle: Worker[] = [];
  const queue: FrameJob[] = [];
  const running = new Map<Worker, FrameJob>();
  let failure: Error | undefined;

  const dispatch = () => {
    while (queue.length > 0 && idle.length > 0) {
      const worker = idle.pop()!;
      const job = queue.shift()!;
      running.set(worker, job);
      worker.postMessage({ seq: job.seq, buf: job.buffer, params }, [
        job.buffer,
      ]);
    }
    if (failure) {
      for (const job of queue.splice(0)) {
        job.reject(failure);
      }
    }
  };

  const pool = Array.from({ length: workers }, () => {
    const worker = new Worker(workerSource, { eval: true });
    worker.on("message", ({ seq, buf, error }: FrameResult) => {
      const job = running.get(worker);
      running.delete(worker);
      idle.push(worker);
      if (job) {
        if (error || !buf) {
          job.reject(
            new Error(`zstd frame compression failed: ${error ?? "no output"}`),
          );
        } else {
          job.resolve(buf);
        }
      }
      dispatch();
    });
    worker.on("error", (error: Error) => {
      running.get(worker)?.reject(error);
      running.delete(worker);
      failure ??= error;
      dispatch();
    });
    idle.push(worker);
    return worker;
  });

  return {
    submit(seq: number, chunk: Buffer): Promise<ArrayBuffer> {
      if (failure) {
        return Promise.reject(failure);
      }
      // Stream chunks may be views into larger buffers; transfer an exact copy.
      const buffer = (chunk.buffer as ArrayBuffer).slice(
        chunk.byteOffset,
        chunk.byteOffset + chunk.byteLength,
      );
      return new Promise((resolve, reject) => {
        queue.push({ seq, buffer, resolve, reject });
        dispatch();
      });
    },
    async destroy(): Promise<void> {
      await Promise.allSettled(pool.map((worker) => worker.terminate()));
    },
  };
}

// Streams the archive once, cutting it into frames that are compressed
// concurrently and appended to `destination` in order. At most `workers`
// frames are in flight and the archive is paused while every worker is busy,
// so memory stays bounded by about (workers + 1) frames plus the largest tar
// entry. Frames end on the first tar entry boundary at or after `frameSize`,
// so the layout never depends on stream chunking or worker scheduling, and the
// returned index describes them for the v2 stub.
//
// Lazy members use `entryPerFrame`: every entry (with its pax/long-name
// records) becomes its own frame, laid out by alignLazyFrame, and the
// end-of-archive blocks are dropped.
//
// With `alignLarge`, every regular file of at least ALIGN_LARGE_MIN bytes gets
// a frame of its own, laid out the same way, so the stub can decode it
// straight into its file; `aligned` lists those frames and file sizes.
//
// An aligned frame longer than `partBytes` is compressed in parts (see
// zstdPartBytes), each part a job of its own on the pool; `parts[seq]` holds
// their compressed and uncompressed sizes, and `aligned` entries carry them.
async function compressStreamInFrames({
  archive,
  destination,
  params,
  frameSize,
  workers,
  partBytes = zstdPartBytes(),
  entryPerFrame = false,
  hashFrames = false,
  alignLarge = false,
}: {
  archive: ArchiveLike;
  destination: string;
  params: Record<number, number>;
  frameSize: number;
  workers: number;
  partBytes?: number;
  entryPerFrame?: boolean;
  hashFrames?: boolean;
  alignLarge?: boolean;
}): Promise<{
  size: number;
  index: Buffer;
  hashes: string[];
  aligned: AlignedFrame[];
  parts: Array<FramePart[] | undefined>;
}> {
  if (entryPerFrame) {
    frameSize = 1;
  }
  const pool = createZstdFramePool(workers, params);
  const handle = await fsp.open(destination, "w");
  const frames = new Map<number, ArrayBuffer>();
  const uncompressedSizes: number[] = [];
  const writtenFrames: Array<{ offset: number; size: number }> = [];
  const hashes: string[] = [];
  const aligned: AlignedFrame[] = [];
  const parts: Array<FramePart[] | undefined> = [];
  const submits: Array<Promise<unknown>> = [];
  let writeChain = Promise.resolve();
  let nextToWrite = 0;
  let written = 0;
  let failure: Error | undefined;
  let resumeReading: (() => void) | undefined;

  const wakeReader = () => {
    const resume = resumeReading;
    resumeReading = undefined;
    resume?.();
  };

  const flush = () => {
    for (
      let seqToWrite = nextToWrite;
      frames.has(seqToWrite);
      seqToWrite += 1
    ) {
      const frame = frames.get(seqToWrite)!;
      frames.delete(seqToWrite);
      nextToWrite += 1;
      writeChain = writeChain
        .then(async () => {
          // Writes are chained in sequence order, so `written` is stable here.
          writtenFrames[seqToWrite] = {
            offset: written,
            size: frame.byteLength,
          };
          written += frame.byteLength;
          const bytes = Buffer.from(frame);
          if (hashFrames) {
            hashes[seqToWrite] = createHash("sha256")
              .update(bytes)
              .digest("hex");
          }
          await handle.write(bytes);
        })
        .catch((error: Error) => {
          failure ??= error;
        });
    }
  };

  archive.on("error", (error) => {
    failure ??= error;
    wakeReader();
  });

  try {
    const carry: Buffer[] = [];
    let carryLength = 0;
    let seq = 0;
    let inFlight = 0;

    // `aligned` frames may be split into parts, every other frame stays whole.
    const submitFrame = (chunk: Buffer, aligned = false) => {
      if (chunk.length > MAX_ZSTD_FRAME_BYTES) {
        // Only a single tar entry this large can produce such a frame.
        throw new Error(
          `A payload entry needs a ${chunk.length}-byte frame, above the ${MAX_ZSTD_FRAME_BYTES}-byte v2 limit; use --payload-format v1.`,
        );
      }
      const currentSeq = seq;
      seq += 1;
      inFlight += 1;
      uncompressedSizes[currentSeq] = chunk.length;
      const pieces = aligned ? splitAlignedFrame(chunk, partBytes) : [chunk];
      const submit = Promise.all(
        pieces.map((piece) => pool.submit(currentSeq, piece)),
      )
        .then((compressed) => {
          if (pieces.length === 1) {
            frames.set(currentSeq, compressed[0]);
          } else {
            parts[currentSeq] = compressed.map((part, i) => [
              part.byteLength,
              pieces[i].length,
            ]);
            const joined = Buffer.concat(
              compressed.map((part) => Buffer.from(part)),
            );
            frames.set(
              currentSeq,
              joined.buffer.slice(
                joined.byteOffset,
                joined.byteOffset + joined.byteLength,
              ) as ArrayBuffer,
            );
          }
          flush();
        })
        .finally(() => {
          inFlight -= 1;
          wakeReader();
        });
      submits.push(submit);
    };

    // Cut exactly at byte offsets that cannot depend on how the stream arrived
    // in chunks: frame-size multiples, or entry boundaries for v2.
    const takeFrame = (size: number): Buffer | undefined => {
      if (carryLength < size) {
        return undefined;
      }
      const [first] = carry;
      if (first.length === size) {
        carry.shift();
        carryLength -= size;
        return first;
      }
      const joined = Buffer.concat(carry, carryLength);
      const remainder = Buffer.from(joined.subarray(size));
      carry.splice(0, carry.length, remainder);
      carryLength = remainder.length;
      return joined.subarray(0, size);
    };

    // v2 framing tracks tar headers in the buffered bytes so a cut lands
    // between entries. Only the 512-byte headers are read; content passes
    // through untouched.
    const header = Buffer.alloc(512);
    let carryBase = 0; // absolute offset of carry[0]
    let parsePos = 0; // absolute offset of the next header to inspect
    // Absolute offsets where frames end, in order. A frame ends at the first
    // entry boundary at or after `frameSize` bytes from its start, which is a
    // function of the tar bytes alone: using "the latest boundary parsed so
    // far" instead would depend on how the stream happened to be chunked, and
    // chunking varies with backpressure, so with the worker count. pax ('x')
    // and GNU long-name/link ('L', 'K') records describe the entry that
    // follows them and are never a boundary: the stub would fail on "members
    // describing a future member" or extract under a truncated name. A cut
    // with a `size` ends the frame of one large file (see `alignLarge`).
    const cuts: Array<{ at: number; size?: number }> = [];
    let recordsStart: number | undefined; // the next entry's first x/L/K record
    let frameStart = 0;
    let endMarkerSeen = false;

    const parseTarHeaders = () => {
      while (!endMarkerSeen) {
        const headerOffset = parsePos - carryBase;
        if (carryLength - headerOffset < 512) {
          return;
        }
        if (carry[0].length >= headerOffset + 512) {
          header.set(carry[0].subarray(headerOffset, headerOffset + 512));
        } else {
          const parts: Buffer[] = [];
          let need = 512;
          let skip = headerOffset;
          for (const chunk of carry) {
            if (need <= 0) {
              break;
            }
            if (chunk.length <= skip) {
              // Whole chunk lies before the header.
              skip -= chunk.length;
              continue;
            }
            const take = Math.min(chunk.length - skip, need);
            parts.push(chunk.subarray(skip, skip + take));
            need -= take;
            skip = 0;
          }
          header.set(Buffer.concat(parts));
        }
        // All-zero header: end-of-archive. Never cut past it, so the final
        // frame always carries the end blocks.
        if (header.every((byte) => byte === 0)) {
          endMarkerSeen = true;
          return;
        }
        const typeflag = String.fromCharCode(header[156]);
        if (typeflag === "g") {
          // A global pax header applies to every later entry, which a frame
          // decoded on its own would never see.
          throw new Error(
            "Global pax headers are not supported by payload format v2; use --payload-format v1.",
          );
        }
        const entrySize = tarEntrySize(header);
        const entryTotal = 512 + Math.ceil(entrySize / 512) * 512;
        if (carryLength - headerOffset < entryTotal) {
          return;
        }
        const headerPos = parsePos;
        parsePos += entryTotal;
        if (["x", "L", "K"].includes(typeflag)) {
          recordsStart ??= headerPos;
          continue;
        }
        const entryStart = recordsStart ?? headerPos;
        recordsStart = undefined;
        if (
          alignLarge &&
          ["0", "\0", "7"].includes(typeflag) &&
          entrySize >= ALIGN_LARGE_MIN
        ) {
          // The current frame ends before the file's records.
          if (entryStart > frameStart) {
            cuts.push({ at: entryStart });
          }
          cuts.push({ at: parsePos, size: entrySize });
          frameStart = parsePos;
        } else if (parsePos - frameStart >= frameSize) {
          cuts.push({ at: parsePos });
          frameStart = parsePos;
        }
      }
    };

    for await (const chunk of archive) {
      carry.push(chunk);
      carryLength += chunk.length;
      parseTarHeaders();
      for (;;) {
        // Cuts are entry boundaries before the end-of-archive blocks, so those
        // always stay in the final frame.
        if (cuts.length === 0) {
          break;
        }
        const cut = cuts.shift()!;
        const cutSize = cut.at - carryBase;
        if (inFlight >= workers) {
          await new Promise<void>((resolve) => {
            resumeReading = resolve;
          });
        }
        if (failure) {
          throw failure;
        }
        const frame = takeFrame(cutSize)!;
        if (cut.size !== undefined) {
          aligned.push({ frame: seq, size: cut.size });
        }
        if (entryPerFrame || cut.size !== undefined) {
          submitFrame(alignLazyFrame(frame), true);
        } else {
          submitFrame(frame);
        }
        carryBase += cutSize;
      }
    }

    if (entryPerFrame) {
      // Only the end-of-archive blocks remain; each lazy frame is decoded on
      // its own and must hold exactly one entry.
      if (!Buffer.concat(carry, carryLength).every((byte) => byte === 0)) {
        throw new Error("Lazy member stream did not end on an entry boundary.");
      }
    } else if (carryLength > 0 || seq === 0) {
      // The final frame also carries the tar end-of-archive blocks, even when
      // it is smaller than the frame size; an empty stream still gets one
      // frame.
      submitFrame(Buffer.concat(carry, carryLength));
    }

    await Promise.all(submits);
    await writeChain;
    if (failure) {
      throw failure;
    }
    for (const entry of aligned) {
      if (parts[entry.frame]) {
        entry.parts = parts[entry.frame];
      }
    }
    const index = Buffer.alloc(writtenFrames.length * indexEntrySize);
    writtenFrames.forEach((frame, i) => {
      index.writeBigUInt64LE(BigInt(frame.offset), i * indexEntrySize);
      index.writeBigUInt64LE(BigInt(frame.size), i * indexEntrySize + 8);
      index.writeBigUInt64LE(
        BigInt(uncompressedSizes[i]),
        i * indexEntrySize + 16,
      );
    });
    return { size: written, index, hashes, aligned, parts };
  } finally {
    await pool.destroy();
    await handle.close();
  }
}

// Lazy member data starts at this offset multiple inside its decoded frame,
// which covers 4, 16 and 64 KiB pages.
const LAZY_DATA_ALIGN = 64 * 1024;

// Hot files this large get an aligned frame of their own (see alignLarge).
const ALIGN_LARGE_MIN = 8 * 1024 * 1024;

// One zstd frame of a split frame: its compressed and uncompressed sizes.
type FramePart = [number, number];

// A footer `aligned` entry: a hot frame holding one large file, laid out by
// alignLazyFrame, the file's size, and the frame's parts when it is split.
interface AlignedFrame {
  frame: number;
  size: number;
  parts?: FramePart[];
}

// Lays out one lazy frame (one entry, with its pax and GNU long-name records)
// for in-place decoding: a pax header leads the frame, carrying the entry's
// own pax records, if any, plus a `comment` record padded so that the entry's
// data starts at a LAZY_DATA_ALIGN multiple of the decoded frame. The frame
// then ends right after the data's 512-byte padding, so the stub finds the
// data offset from the frame and member sizes alone and maps the member's
// file straight under it. tar readers ignore `comment` (POSIX pax), so old
// stubs, the Windows stub and tar extract the frame as before.
function alignLazyFrame(frame: Buffer): Buffer {
  let pos = 0;
  const records: Buffer[] = [];
  const longNames: Buffer[] = [];
  for (;;) {
    const header = frame.subarray(pos, pos + 512);
    const typeflag = String.fromCharCode(header[156]);
    const size = tarEntrySize(header);
    const total = 512 + Math.ceil(size / 512) * 512;
    if (typeflag === "x") {
      records.push(frame.subarray(pos + 512, pos + 512 + size));
    } else if (typeflag === "L" || typeflag === "K") {
      longNames.push(frame.subarray(pos, pos + total));
    } else {
      const own = Buffer.concat(records);
      const longNameBytes = longNames.reduce((sum, b) => sum + b.length, 0);
      // The new pax header, its records, the long names and the entry's
      // header come before the data.
      let paxLength =
        (LAZY_DATA_ALIGN - ((1024 + longNameBytes) % LAZY_DATA_ALIGN)) %
        LAZY_DATA_ALIGN;
      while (paxLength < own.length + 32) {
        paxLength += LAZY_DATA_ALIGN;
      }
      const commentLength = paxLength - own.length;
      const digits = String(commentLength).length;
      const comment = Buffer.from(
        `${commentLength} comment=${"0".repeat(commentLength - digits - 10)}\n`,
      );
      return Buffer.concat([
        paxHeaderFor(header, paxLength),
        own,
        comment,
        ...longNames,
        frame.subarray(pos),
      ]);
    }
    pos += total;
  }
}

// A pax ('x') header of `size` record bytes for the entry described by
// `entry`: its ustar fields (owner, mtime, magic) with the pax name, mode and
// type, so the bytes follow from the entry alone.
function paxHeaderFor(entry: Buffer, size: number): Buffer {
  const header = Buffer.from(entry);
  header.fill(0, 0, 100);
  header.write("PaxHeader", 0, "ascii");
  header.write("0000644\0", 100, "ascii");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  header[156] = "x".charCodeAt(0);
  header.fill(0, 157, 257); // linkname
  header.fill(0, 345, 500); // ustar prefix
  header.fill(0x20, 148, 156);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return header;
}

// Size field of a tar header: octal at 124..136, or GNU base-256 when the
// high bit of the first byte is set.
function tarEntrySize(header: Buffer): number {
  if (header[124] & 0x80) {
    let size = header[124] & 0x7f;
    for (let i = 125; i < 136; i += 1) {
      size = size * 256 + header[i];
    }
    return size;
  }
  return Number.parseInt(header.subarray(124, 136).toString("utf8"), 8) || 0;
}

type ArchiveLike = Transform & {
  file(filename: string, data: { name: string; stats?: Stats }): unknown;
  append(
    source: Buffer,
    data: { name: string; type: "symlink"; linkname: string; date?: Date },
  ): unknown;
  finalize(): Promise<void>;
};

// archiver v8 is ESM-only and exposes named exports at runtime, while
// @types/archiver still models the older default-export factory API.
const { TarArchive } = archiverModule as unknown as {
  TarArchive: new () => ArchiveLike;
};

type PayloadCompression = "gzip" | "zstd";

const darwinSystemLibraryPrefixes = ["/System/Library/", "/usr/lib/"];
const linuxSystemLibraryPrefixes = ["/lib", "/lib64", "/usr/lib", "/usr/lib64"];

function resolveUpxCommand(): { command: string; shell?: boolean } {
  if (process.platform !== "win32") {
    return { command: "upx" };
  }

  const pathKey = Object.keys(process.env).find(
    (key) => key.toLowerCase() === "path",
  );
  const pathValue = pathKey ? (process.env[pathKey] ?? "") : "";
  const pathExtensions = (
    process.env.PATHEXT?.split(";") ?? [".COM", ".EXE", ".BAT", ".CMD"]
  )
    .filter(Boolean)
    .map((extension) => extension.toLowerCase());
  const candidateNames = [
    "upx",
    ...pathExtensions.map((extension) => `upx${extension}`),
  ];

  for (const directory of pathValue.split(path.delimiter)) {
    if (!directory) {
      continue;
    }

    for (const candidateName of candidateNames) {
      const candidatePath = path.join(directory, candidateName);
      if (!existsSync(candidatePath)) {
        continue;
      }

      const extension = path.extname(candidatePath).toLowerCase();
      return {
        command: candidatePath,
        shell: extension === ".cmd" || extension === ".bat",
      };
    }
  }

  return { command: "upx" };
}

async function runUpx(file: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const { command, shell } = resolveUpxCommand();
    const upxProcess = spawn(command, [...args, file], {
      shell,
      stdio: "inherit",
    });

    upxProcess.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        reject(
          new Error(
            "UPX command not found. Please install UPX and ensure it is in your system's PATH.",
          ),
        );
      } else {
        reject(error);
      }
    });

    upxProcess.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`UPX process exited with code ${code}`));
      } else {
        resolve();
      }
    });
  });
}

// Build inputs no packaged app needs at run time. `exclude` replaces this list,
// so extend it (`[...defaultExcludes, "tmp/**"]`) to keep it.
export const defaultExcludes: readonly string[] = Object.freeze([
  ".*",
  "*.exe",
  "*.exe.sha256",
  "*.exe.sha512",
  "*.sha256",
  "*.sha512",
  "*.yml",
  "*.sh",
  "package-lock.json",
  "pnpm-lock.yaml",
  "tsconfig.json",
  "deno.json",
  "jsr.json",
  ".git/**",
  ".github/**",
  ".vscode/**",
  "**/*/*.env",
  "contrib/**",
  "docs/**",
  "test/**",
  "types/**",
  "binary-metadata.json",
  "node_modules/*/.github/**",
  "node_modules/*/.vscode/**",
  "node_modules/*/doc/**",
  "node_modules/*/docs/**",
  "node_modules/*/test/**",
  "node_modules/*/tests/**",
  "node_modules/*/__tests__/**",
  "node_modules/*/testing/**",
  "node_modules/*/example/**",
  "node_modules/*/examples/**",
  "node_modules/*/benchmark/**",
  "node_modules/*/benchmarks/**",
  "node_modules/@*/*/.github/**",
  "node_modules/@*/*/.vscode/**",
  "node_modules/@*/*/doc/**",
  "node_modules/@*/*/docs/**",
  "node_modules/@*/*/test/**",
  "node_modules/@*/*/tests/**",
  "node_modules/@*/*/__tests__/**",
  "node_modules/@*/*/testing/**",
  "node_modules/@*/*/example/**",
  "node_modules/@*/*/examples/**",
  "node_modules/@*/*/benchmark/**",
  "node_modules/@*/*/benchmarks/**",
  "node_modules/**/*.d.ts",
  "node_modules/**/*.d.mts",
  "node_modules/**/*.d.cts",
  // TypeScript / Flow sources are never loaded by the Node runtime. License and
  // NOTICE files are intentionally kept for compliance and SBOM fidelity.
  "node_modules/**/*.ts",
  "node_modules/**/*.mts",
  "node_modules/**/*.cts",
  "node_modules/**/*.flow",
  "node_modules/**/*.tsbuildinfo",
  "node_modules/**/*.map",
  "node_modules/**/*.js.map",
  "node_modules/**/*.md",
  "node_modules/**/*.markdown",
  "node_modules/**/README",
  "node_modules/**/README.*",
  "node_modules/**/CHANGELOG",
  "node_modules/**/CHANGELOG.*",
  "node_modules/**/CHANGES",
  "node_modules/**/CHANGES.*",
  "node_modules/**/HISTORY",
  "node_modules/**/HISTORY.*",
  "node_modules/**/AUTHORS",
  "node_modules/**/AUTHORS.*",
  "node_modules/**/CONTRIBUTORS",
  "node_modules/**/CONTRIBUTORS.*",
  // Tooling / editor config that ships inside packages but is inert at runtime.
  "node_modules/**/tsconfig.json",
  "node_modules/**/tsconfig.*.json",
  "node_modules/**/.editorconfig",
  "node_modules/**/.eslintrc",
  "node_modules/**/.eslintrc.*",
  "node_modules/**/.eslintignore",
  "node_modules/**/.prettierrc",
  "node_modules/**/.prettierrc.*",
  "node_modules/**/.prettierignore",
  "node_modules/**/.babelrc",
  "node_modules/**/.babelrc.*",
  "node_modules/**/.npmignore",
  "node_modules/**/.gitattributes",
  "node_modules/**/.nvmrc",
  "node_modules/**/.nycrc",
  "node_modules/**/.nycrc.*",
  "node_modules/**/.travis.yml",
  "bom.json",
  "biome.json",
  "jest.config.js",
]);

interface Component {
  group: string | undefined;
  name: string;
  description?: string;
  license?: string;
  version?: string;
  purl: string;
  "bom-ref": string;
  author?: string;
  type?: string;
  scope?: string;
  cpe?: string;
  components?: Component[];
  properties?: Array<{
    name: string;
    value: string;
  }>;
  externalReferences?: Array<{
    url: string;
    type: string;
    comment?: string;
  }>;
}

interface DependencyGraphEntry {
  ref: string;
  dependsOn: string[];
}

// A lazy member: an executable packed in its own frame at the end of the
// payload. The v2 stub writes a small placeholder on a cold start and decodes
// the frame the first time the placeholder runs. `sha256` is over the frame's
// compressed bytes, all of its `parts` when it is split.
interface LazyMember {
  path: string;
  frame: number;
  mode: number;
  size: number;
  sha256: string;
  parts?: FramePart[];
}

// What runs the application: the bundled Node.js, an executable that Bun
// compiles from the entry point, or whatever the command brings itself.
export type Runtime = "node" | "bun" | "none";

interface RuntimeOptions {
  runtime?: Runtime;
  // `includeNode: false` is the older spelling of `runtime: "none"`.
  includeNode?: boolean;
  bunMode?: BunMode;
  entry?: string;
  bunBuildArgs?: readonly string[];
  // Write Bun's executable as the output, with no stub or payload.
  direct?: boolean;
}

interface TargetOptions extends RuntimeOptions {
  output: string;
  command?: string[];
  metadataFile?: string;
  force?: boolean;
  identifier?: string;
  uncompressionMessage?: string;
}

interface CommonBuildOptions extends RuntimeOptions {
  input: string;
  exclude?: readonly string[];
  bun?: string;
  stub?: string;
  compression?: PayloadCompression;
  payloadFormat?: PayloadFormat;
  lazy?: string[];
  lazyAuto?: boolean;
  upx?: boolean;
  upxArgs?: string[];
  stripNode?: boolean;
}

interface PortableNodeBundle {
  root: string;
  // Whether the Node executable was stripped (see stripPortableBinary).
  stripped: boolean;
  // Shared libraries copied next to Node, as paths inside the app.
  libraries: string[];
}

interface CliOptions {
  input?: string;
  output?: string;
  targetsFile?: string;
  metadataFile: string;
  force: boolean;
  exclude?: readonly string[];
  includeNode?: boolean;
  runtime?: Runtime;
  bun?: string;
  bunMode?: BunMode;
  entry?: string;
  bunBuildArgs?: string[];
  direct?: boolean;
  stub?: string;
  identifier?: string;
  removeBuildDirectory: boolean;
  uncompressionMessage?: string;
  upx: boolean;
  upxArgs?: string[];
  compression?: PayloadCompression;
  payloadFormat?: PayloadFormat;
  lazy?: string[];
  lazyAuto: boolean;
  stripNode: boolean;
}

interface ParsedCliArguments {
  options: CliOptions;
  command: string[];
  showHelp: boolean;
  showVersion: boolean;
}

function randomToken(length: number): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = randomBytes(length);
  let token = "";

  for (const byte of bytes) {
    token += alphabet[byte % alphabet.length];
  }

  return token;
}

function stripIndent(
  strings: TemplateStringsArray,
  ...values: Array<string | number | undefined>
): string {
  const fullText = strings.reduce((result, stringPart, index) => {
    const value = index < values.length ? String(values[index] ?? "") : "";
    return result + stringPart + value;
  }, "");
  const lines = fullText.replace(/^\n/, "").split("\n");
  const indents = lines
    .filter((line) => line.trim().length > 0)
    .map((line) => line.match(/^\s*/)?.[0].length ?? 0);
  const minIndent = indents.length > 0 ? Math.min(...indents) : 0;

  return lines
    .map((line) => line.slice(minIndent))
    .join("\n")
    .trimEnd();
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fsp.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function ensureDir(dirPath: string): Promise<void> {
  await fsp.mkdir(dirPath, { recursive: true });
}

async function removePath(targetPath: string): Promise<void> {
  await fsp.rm(targetPath, { recursive: true, force: true });
}

async function readJsonFile(filePath: string): Promise<any> {
  return JSON.parse(await fsp.readFile(filePath, "utf8"));
}

async function writeJsonFile(
  filePath: string,
  value: unknown,
  spaces = 0,
): Promise<void> {
  await fsp.writeFile(filePath, JSON.stringify(value, null, spaces), "utf8");
}

function matchesGlobCompat(targetPath: string, pattern: string): boolean {
  return (
    path.matchesGlob(targetPath, pattern) ||
    (pattern.startsWith("**/") &&
      path.matchesGlob(targetPath, pattern.slice(3)))
  );
}

function isExcludedPath(
  relativePath: string,
  exclude: readonly string[],
): boolean {
  const normalizedPath = normalizeArchivePath(relativePath);
  const segments = normalizedPath.split("/");
  const ancestors: string[] = [];

  for (let index = 1; index < segments.length; index += 1) {
    ancestors.push(segments.slice(0, index).join("/"));
  }

  return exclude.some(
    (pattern) =>
      matchesGlobCompat(normalizedPath, pattern) ||
      ancestors.some((ancestor) => matchesGlobCompat(ancestor, pattern)),
  );
}

function shouldPruneDirectory(
  relativePath: string,
  exclude: readonly string[],
): boolean {
  const normalizedPath = normalizeArchivePath(relativePath);

  return exclude.some(
    (pattern) =>
      matchesGlobCompat(normalizedPath, pattern) ||
      matchesGlobCompat(`${normalizedPath}/__caxa_probe__`, pattern),
  );
}

const commandPlaceholder = /\{\{\s*caxa\s*\}\}/;

// A token that is one path under the app, alone or as an option's value.
const wholePathToken = /^(?:-[^=\s{]*=)?\{\{\s*caxa\s*\}\}\/(.*)$/s;

// A path inside a longer token ends at the first of these characters.
const embeddedPathToken = /\{\{\s*caxa\s*\}\}\/([^\s"'=:;,]+)/g;

// With one of these, what follows the placeholder may be more than a path.
const notOnlyAPath = /[\s"'`=:;,*?$%|&<>]/;

// The name `segment` has in `directory`. The fallback covers file systems that
// ignore case or Unicode normalization, where the packaged app must still get
// the file under the name it has on disk.
async function findEntryName(
  directory: string,
  segment: string,
): Promise<string | undefined> {
  const names = await fsp.readdir(directory);
  if (names.includes(segment)) {
    return segment;
  }
  if (!(await pathExists(path.join(directory, segment)))) {
    return undefined;
  }
  const fold = (name: string) => name.normalize("NFC").toLowerCase();
  return names.find((name) => fold(name) === fold(segment));
}

// Looks `reference` up in the input and returns the files and symlinks the app
// needs for it to exist: none for a directory, or for a path that leaves the
// input. Returns undefined when nothing is there.
async function resolveInputPath(
  input: string,
  reference: string,
): Promise<string[] | undefined> {
  const needed: string[] = [];
  const resolved: string[] = [];
  let pending = reference.split("/");
  let links = 0;

  while (pending.length > 0) {
    const segment = pending.shift()!;
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (resolved.pop() === undefined) {
        return needed;
      }
      continue;
    }
    const directory = path.join(input, ...resolved);
    if (!(await fsp.stat(directory)).isDirectory()) {
      return undefined;
    }
    const name = await findEntryName(directory, segment);
    if (name === undefined) {
      return undefined;
    }
    resolved.push(name);
    const stats = await fsp.lstat(path.join(input, ...resolved));
    if (stats.isSymbolicLink()) {
      links += 1;
      if (links > 40) {
        return undefined;
      }
      needed.push(resolved.join("/"));
      const target = await fsp.readlink(path.join(input, ...resolved));
      if (path.isAbsolute(target)) {
        return needed;
      }
      resolved.pop();
      pending = [...normalizeArchivePath(target).split("/"), ...pending];
    } else if (pending.length === 0 && stats.isFile()) {
      needed.push(resolved.join("/"));
    }
  }
  return needed;
}

// The bundled Node runtime is appended to the payload after the input files
// (see preparePortableNodeBundle), so a command may name it although the input
// does not have it. `nodeName` is the runtime's file name.
function isBundledNodePath(reference: string, nodeName: string): boolean {
  const [modules, bin, entry, ...rest] = path.posix
    .normalize(reference)
    .split("/");
  if (modules !== "node_modules" || (bin ?? ".bin") !== ".bin") {
    return false;
  }
  if (entry === undefined || entry === "") {
    return true;
  }
  if (process.platform === "win32") {
    const name = entry.toLowerCase();
    return (
      name === nodeName.toLowerCase() ||
      `${name}.exe` === nodeName.toLowerCase() ||
      name.endsWith(".dll")
    );
  }
  if (entry === `${nodeName}-libs`) {
    return true;
  }
  return rest.length === 0 && [nodeName, `${nodeName}-real`].includes(entry);
}

// The input files that the commands name through `{{caxa}}/...`. These are
// packaged whatever the excludes say, and stay eager under --lazy-auto. A
// command fails the build when its executable, or an argument that is a single
// path (alone or as `--option=path`), is not there. A path inside a longer
// string, and a path ending in `/`, which may be a directory the app creates,
// are only reported when missing; globs and shell expressions are ignored.
async function resolveCommandFiles({
  input,
  commands,
  isProvided,
}: {
  input: string;
  commands: string[][];
  // Whether caxa itself adds this path to the app.
  isProvided: (reference: string) => boolean;
}): Promise<Set<string>> {
  const files = new Set<string>();

  // True when `reference` will exist in the app.
  const keep = async (
    reference: string,
    position: number,
  ): Promise<boolean> => {
    if (isProvided(reference)) {
      return true;
    }
    // Windows appends `.exe` to a program name, and Node tries these
    // extensions for a script named without one.
    const suffixes = [""];
    if (process.platform === "win32") {
      suffixes.push(".exe");
    }
    if (position > 0) {
      suffixes.push(".js", ".json", ".node");
    }
    for (const suffix of suffixes) {
      const needed = await resolveInputPath(input, `${reference}${suffix}`);
      if (needed) {
        for (const file of needed) {
          files.add(file);
        }
        // The portable Node launcher's twin, when the input brings its own.
        if (position === 0) {
          for (const file of (await resolveInputPath(
            input,
            `${reference}${suffix}-real`,
          )) ?? []) {
            files.add(file);
          }
        }
        return true;
      }
    }
    return false;
  };

  for (const command of commands) {
    for (const [position, token] of command.entries()) {
      const normalized = normalizeArchivePath(token);
      const whole = normalized.match(wholePathToken)?.[1];
      if (whole !== undefined && !commandPlaceholder.test(whole)) {
        if (await keep(whole, position)) {
          continue;
        }
        if (!notOnlyAPath.test(whole) && !whole.endsWith("/")) {
          throw new Error(
            `The command names ‘${token}’, but ‘${whole}’ is not in the input directory ‘${input}’.`,
          );
        }
      }
      for (const [, reference] of normalized.matchAll(embeddedPathToken)) {
        // A glob or shell expression stands for no one file, so there is
        // nothing to report.
        if (!(await keep(reference, position)) && !/[*?$%]/.test(reference)) {
          console.warn(
            `caxa: the command names ‘${reference}’ in ‘${token}’, which is not in the input directory ‘${input}’.`,
          );
        }
      }
    }
  }
  return files;
}

async function walkFiles(
  root: string,
  current: string,
  exclude: readonly string[],
  files: string[],
): Promise<void> {
  const entries = await fsp.readdir(current, { withFileTypes: true });

  for (const entry of entries) {
    const absolutePath = path.join(current, entry.name);
    const relativePath = normalizeArchivePath(
      path.relative(root, absolutePath),
    );

    if (entry.isDirectory()) {
      if (shouldPruneDirectory(relativePath, exclude)) {
        continue;
      }
      await walkFiles(root, absolutePath, exclude, files);
      continue;
    }

    if (isExcludedPath(relativePath, exclude)) {
      continue;
    }

    if (entry.isFile() || entry.isSymbolicLink()) {
      files.push(relativePath);
    }
  }
}

async function copyEntry(
  sourcePath: string,
  destinationPath: string,
): Promise<void> {
  const stats = await fsp.lstat(sourcePath);
  await ensureDir(path.dirname(destinationPath));

  if (stats.isSymbolicLink()) {
    const linkTarget = await fsp.readlink(sourcePath);
    await removePath(destinationPath);
    await fsp.symlink(linkTarget, destinationPath);
    return;
  }

  await fsp.copyFile(sourcePath, destinationPath);
  await fsp.chmod(destinationPath, stats.mode);
}

async function setDeterministicFileTimes(filePath: string): Promise<void> {
  const fixedTimestamp = new Date(0);
  await fsp.utimes(filePath, fixedTimestamp, fixedTimestamp);
}

function createCliHelpText(version: string): string {
  return stripIndent`
    Usage: caxa [options] [command...]

    Package Node.js applications into executable binaries

    Arguments:
      command                                The command to run. Paths must be absolute.
                                             The '{{caxa}}' placeholder is substituted for the extraction directory.
                                             The 'node' executable is available at '{{caxa}}/node_modules/.bin/node'.
                                             With --runtime bun it defaults to '{{caxa}}/app/main'
                                             ('{{caxa}}/app/main.exe' on Windows).

    Options:
      -i, --input <input>                    [Required] Input directory to package.
      -o, --output <output>                  Path where the executable will be produced.
                                             On Windows, must end in '.exe'.
      --targets-file <path>                  JSON file describing multiple native outputs to build from a single payload.
      --metadata-file <path>                 Metadata file name for capturing npm components and dependencies in the bundled binary.
      -F, --no-force                         Don’t overwrite output if it exists.
      -e, --exclude <path...>                Paths to exclude from the build (glob patterns).
      --runtime <runtime>                    What runs the application: 'node' (default) bundles Node.js, 'bun' compiles
                                             --entry with Bun into app/main, 'none' adds no runtime.
      -N, --no-include-node                  Don’t copy the Node.js executable (the same as --runtime none).
      --entry <file>                         Entry point to compile with Bun, relative to --input.
      --bun <path>                           Bun 1.5.0 or later (default: 'bun' on PATH). caxa never downloads it.
      --bun-mode <mode>                      'bytecode' (default) or 'aot' (experimental in Bun, machine code, no JIT).
      --bun-build-arg <arg>                  Pass one 'bun build' flag through, as '--flag' or '--flag=value'. Repeatable.
      --direct                               With --runtime bun, write Bun's executable as the output, with no stub or
                                             payload. It can be code signed. Takes no command, and fails if the input
                                             holds files that were not compiled into it.
      --no-strip-node                        Bundle the Node.js executable with its symbol table (by default it is
                                             stripped; on macOS it is then signed ad hoc).
      -s, --stub <path>                      Path to the stub.
      --identifier <id>                      Build identifier used for the extraction path (default: derived from
                                             the payload).
      -B, --no-remove-build-directory        Ignored since v3 (streaming build).
      -m, --uncompression-message <msg>      Message to show during extraction.
      --upx                                  Compress the runtime stub with UPX (the bundled Node.js is left
                                             uncompressed).
      --upx-args <args...>                   Arguments to pass to UPX (e.g., '--best --lzma').
      -c, --compression <type>               Payload compression: 'gzip' or 'zstd'. Native outputs default to 'zstd'.
      --payload-format <format>              Payload format: 'v1' (single stream) or 'v2' (frames with an index, default for
                                             native zstd payloads). 'v2' requires zstd and native outputs.
      --lazy <glob>                          Executables (relative to --input) to extract on first use instead of on
                                             a cold start. Repeatable; requires the v2 payload format. CAXA_LAZY adds
                                             newline- or comma-separated globs.
      --lazy-auto                            Also make every native executable of at least 1 MiB a lazy member
                                             (files the command names stay eager). CAXA_LAZY_AUTO=1 is the
                                             environment form.
      -V, --version                          Output the version number.
      -h, --help                             Display help for command.

    Version:
      ${version}
  `;
}

function parseCompressionOption(
  compression: string | undefined,
): PayloadCompression | undefined {
  if (compression === undefined) {
    return undefined;
  }

  if (compression !== "gzip" && compression !== "zstd") {
    throw new Error(
      `Unsupported compression '${compression}'. Expected 'gzip' or 'zstd'.`,
    );
  }

  return compression;
}

function parsePayloadFormatOption(
  format: string | undefined,
): PayloadFormat | undefined {
  if (format === undefined) {
    return undefined;
  }

  if (format !== "v1" && format !== "v2") {
    throw new Error(
      `Unsupported payload format '${format}'. Expected 'v1' or 'v2'.`,
    );
  }

  return format;
}

// v2 payloads are a native-output zstd feature; .sh and .app outputs keep
// their previous layout no matter what the default says.
function resolvePayloadFormat(
  requested: PayloadFormat | undefined,
  output: string,
): PayloadFormat {
  if (requested === "v2") {
    if (output.endsWith(".app") || output.endsWith(".sh")) {
      throw new Error(
        `Payload format 'v2' supports native outputs only; '${output}' keeps the previous format. Use 'v1' or omit the option.`,
      );
    }
    return "v2";
  }
  if (requested === "v1") {
    return "v1";
  }
  return output.endsWith(".app") || output.endsWith(".sh") ? "v1" : "v2";
}

const cliOptions = {
  input: { type: "string", short: "i" },
  output: { type: "string", short: "o" },
  "targets-file": { type: "string" },
  "metadata-file": { type: "string" },
  "no-force": { type: "boolean", short: "F" },
  exclude: { type: "string", short: "e", multiple: true },
  "no-include-node": { type: "boolean", short: "N" },
  runtime: { type: "string" },
  bun: { type: "string" },
  "bun-mode": { type: "string" },
  entry: { type: "string" },
  "bun-build-arg": { type: "string", multiple: true },
  direct: { type: "boolean" },
  "no-strip-node": { type: "boolean" },
  stub: { type: "string", short: "s" },
  identifier: { type: "string" },
  "no-remove-build-directory": { type: "boolean", short: "B" },
  "uncompression-message": { type: "string", short: "m" },
  upx: { type: "boolean" },
  "upx-args": { type: "string", multiple: true },
  compression: { type: "string", short: "c" },
  "payload-format": { type: "string" },
  lazy: { type: "string", multiple: true },
  "lazy-auto": { type: "boolean" },
  version: { type: "boolean", short: "V" },
  help: { type: "boolean", short: "h" },
} as const;

// Every spelling of every caxa option: `--upx-args` takes option-like values
// until the next one of these.
const cliOptionTokens = new Set(
  Object.entries(cliOptions).flatMap(([name, option]) =>
    "short" in option ? [`--${name}`, `-${option.short}`] : [`--${name}`],
  ),
);

function normalizeCliOptionArgs(args: string[]): string[] {
  const normalized: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const currentArg = args[index];
    // Its value is a flag of its own, which parseArgs would not take.
    if (currentArg === "--bun-build-arg" && index + 1 < args.length) {
      index += 1;
      normalized.push(`--bun-build-arg=${args[index]}`);
      continue;
    }
    if (
      currentArg !== "--exclude" &&
      currentArg !== "-e" &&
      currentArg !== "--upx-args"
    ) {
      normalized.push(currentArg);
      continue;
    }

    const acceptsOptionLikeValues = currentArg === "--upx-args";
    const values: string[] = [];
    for (let cursor = index + 1; cursor < args.length; cursor += 1) {
      const candidate = args[cursor];
      if (
        (!acceptsOptionLikeValues && candidate.startsWith("-")) ||
        (acceptsOptionLikeValues && cliOptionTokens.has(candidate))
      ) {
        break;
      }
      values.push(candidate);
      index = cursor;
    }

    if (values.length === 0) {
      normalized.push(currentArg);
      continue;
    }

    for (const value of values) {
      if (currentArg === "--upx-args") {
        normalized.push(`--upx-args=${value}`);
        continue;
      }
      normalized.push(currentArg, value);
    }
  }

  return normalized;
}

function parseCliArguments(argv: string[]): ParsedCliArguments {
  const separatorIndex = argv.indexOf("--");
  const optionArgs =
    separatorIndex === -1 ? argv : argv.slice(0, separatorIndex);
  const separatorCommand =
    separatorIndex === -1 ? [] : argv.slice(separatorIndex + 1);
  const normalizedOptionArgs = normalizeCliOptionArgs(optionArgs);

  const { values, positionals } = parseArgs({
    args: normalizedOptionArgs,
    allowPositionals: true,
    strict: true,
    options: cliOptions,
  });

  return {
    options: {
      input: values.input,
      output: values.output,
      targetsFile: values["targets-file"],
      metadataFile: values["metadata-file"] ?? "binary-metadata.json",
      force: values["no-force"] ? false : true,
      exclude: values.exclude,
      includeNode: values["no-include-node"] ? false : undefined,
      runtime: values.runtime as Runtime | undefined,
      bun: values.bun,
      bunMode: values["bun-mode"] as BunMode | undefined,
      entry: values.entry,
      bunBuildArgs: values["bun-build-arg"],
      direct: values.direct,
      stub: values.stub,
      identifier: values.identifier,
      removeBuildDirectory: values["no-remove-build-directory"] ? false : true,
      uncompressionMessage: values["uncompression-message"],
      upx: values.upx ?? false,
      upxArgs: values["upx-args"],
      compression: parseCompressionOption(values.compression),
      payloadFormat: parsePayloadFormatOption(values["payload-format"]),
      lazy: values.lazy,
      lazyAuto: values["lazy-auto"] ?? false,
      stripNode: values["no-strip-node"] ? false : true,
    },
    command: separatorCommand.length > 0 ? separatorCommand : positionals,
    showHelp: values.help ?? false,
    showVersion: values.version ?? false,
  };
}

function normalizeUpxArgs(args: string[]): string[] {
  return args
    .flatMap((arg) => arg.split(/\s+/))
    .filter((arg) => arg.length > 0);
}

async function createContentAddressedIdentifier(
  payloadPath: string,
): Promise<string> {
  const hash = createHash("sha256");

  for await (const chunk of createReadStream(payloadPath)) {
    hash.update(chunk);
  }

  return `sha256-${hash.digest("hex").slice(0, 32)}`;
}

function normalizeArchivePath(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

function createPayloadTempPath(
  outputDirectory: string,
  compression: PayloadCompression,
): string {
  return path.join(
    outputDirectory,
    `.caxa-payload-${randomToken(12)}.tar.${compression === "zstd" ? "zst" : "gz"}`,
  );
}

function resolveCompressionForOutput(
  output: string,
  requestedCompression?: PayloadCompression,
): PayloadCompression {
  if (requestedCompression) {
    return requestedCompression;
  }

  return output.endsWith(".sh") ? "gzip" : "zstd";
}

function assertCompressionSupported(
  output: string,
  compression: PayloadCompression,
): void {
  if (output.endsWith(".sh") && compression !== "gzip") {
    throw new Error(
      "Shell stub outputs (.sh) currently support gzip payloads only. Use --compression gzip.",
    );
  }
}

async function runCommandCapture(
  command: string,
  args: string[],
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (error) => {
      const cause =
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? `Required command '${command}' was not found in PATH.`
          : (error as Error).message;
      reject(new Error(cause));
    });

    child.on("close", (code) => {
      if (code === 0) {
        resolve(stdout);
        return;
      }

      reject(
        new Error(
          `${command} ${args.join(" ")} exited with code ${code}${stderr ? `: ${stderr.trim()}` : ""}`,
        ),
      );
    });
  });
}

// Runs a command to completion and reports its exit code and output, whatever
// the code; a command that cannot be started still rejects.
async function runCommandStatus(
  command: string,
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      reject(
        new Error(
          (error as NodeJS.ErrnoException).code === "ENOENT"
            ? `Required command '${command}' was not found in PATH.`
            : error.message,
        ),
      );
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

// The bundled Node runtime keeps only the symbols dynamic linking needs.
// Official Node releases ship their full symbol table, about 18 MB of the
// 121 MB Linux x64 binary and 24 MB on macOS arm64, which every cold start
// writes to disk and nothing reads at run time: native addons link against
// the dynamic symbol table (Linux) or the export trie and global symbols
// (macOS), which stay. What goes is the names of Node's internal C++
// functions in native stack traces and `--prof` output; --no-strip-node
// keeps them.
//
// Linux runs `strip` (GNU or LLVM). macOS runs `strip -x`, then signs the
// copy ad hoc with the original's identifier, entitlements and hardened
// runtime flag: stripping invalidates the Node.js Foundation's signature,
// and arm64 macOS does not run a binary whose signature is invalid. Windows
// keeps symbols in separate .pdb files, so there is nothing to strip.
//
// Any failure (no strip or codesign on the build host, a format it does not
// know) restores `copy` from `source` with a warning. Returns whether `copy`
// ends up stripped.
async function stripPortableBinary(
  copy: string,
  source: string,
  kind: "executable" | "library",
): Promise<boolean> {
  if (process.platform !== "linux" && process.platform !== "darwin") {
    return false;
  }
  // Libraries are often read-only (Homebrew installs them 0444), and strip
  // and codesign rewrite the file, so it is writable only meanwhile.
  const { mode } = await fsp.stat(copy);
  await fsp.chmod(copy, mode | 0o200);
  try {
    if (process.platform === "linux") {
      await runCommandCapture("strip", [
        kind === "executable" ? "--strip-all" : "--strip-unneeded",
        copy,
      ]);
    } else {
      await stripAndSignDarwin(copy, source);
    }
    return true;
  } catch (error) {
    console.warn(
      `caxa: bundling ‘${source}’ with its symbols: ${(error as Error).message}`,
    );
    await fsp.copyFile(source, copy);
    return false;
  } finally {
    await fsp.chmod(copy, mode & 0o7777);
  }
}

async function stripAndSignDarwin(copy: string, source: string) {
  const signature = await runCommandStatus("codesign", [
    "-d",
    "--verbose=2",
    source,
  ]);
  // Unsigned (only possible on x86_64): strip it and leave it unsigned.
  if (signature.code !== 0) {
    await runCommandCapture("strip", ["-x", copy]);
    return;
  }
  const identifier = signature.stderr.match(/^Identifier=(.+)$/m)?.[1];
  const runtime = /^CodeDirectory .*flags=0x[0-9a-f]+\([^)]*\bruntime\b/m.test(
    signature.stderr,
  );
  const entitlements = `${copy}.entitlements-${randomToken(8)}.plist`;
  try {
    await runCommandCapture("codesign", [
      "-d",
      "--entitlements",
      entitlements,
      "--xml",
      source,
    ]);
    const hasEntitlements =
      (await pathExists(entitlements)) &&
      (await fsp.stat(entitlements)).size > 0;
    await runCommandCapture("strip", ["-x", copy]);
    await runCommandCapture("codesign", [
      "--force",
      "--sign",
      "-",
      ...(identifier ? ["--identifier", identifier] : []),
      ...(runtime ? ["--options", "runtime"] : []),
      ...(hasEntitlements ? ["--entitlements", entitlements] : []),
      copy,
    ]);
    await runCommandCapture("codesign", ["--verify", "--strict", copy]);
  } finally {
    await removePath(entitlements);
  }
}

function rememberPortableDependency(
  seenDependencies: Map<string, string>,
  dependencyPath: string,
): void {
  const fileName = path.basename(dependencyPath);
  const existing = seenDependencies.get(fileName);
  if (existing && existing !== dependencyPath) {
    throw new Error(
      `Portable Node bundling found conflicting libraries with the same name '${fileName}': '${existing}' and '${dependencyPath}'.`,
    );
  }

  seenDependencies.set(fileName, dependencyPath);
}

async function resolveExistingPath(
  filePath: string | undefined,
): Promise<string | undefined> {
  if (!filePath) {
    return undefined;
  }

  if (!(await pathExists(filePath))) {
    return undefined;
  }

  return fsp.realpath(filePath).catch(() => filePath);
}

async function resolveDarwinDependencyReference(
  dependencyReference: string,
  currentFile: string,
  executablePath: string,
): Promise<string | undefined> {
  const normalizedReference = dependencyReference.trim();

  if (normalizedReference.startsWith("/")) {
    return resolveExistingPath(normalizedReference);
  }

  if (normalizedReference.startsWith("@loader_path/")) {
    return resolveExistingPath(
      path.join(
        path.dirname(currentFile),
        normalizedReference.slice("@loader_path/".length),
      ),
    );
  }

  if (normalizedReference.startsWith("@executable_path/")) {
    return resolveExistingPath(
      path.join(
        path.dirname(executablePath),
        normalizedReference.slice("@executable_path/".length),
      ),
    );
  }

  if (!normalizedReference.startsWith("@rpath/")) {
    return undefined;
  }

  const rpathOutput = await runCommandCapture("otool", ["-l", currentFile]);
  const lines = rpathOutput.split(/\r?\n/);
  const suffix = normalizedReference.slice("@rpath/".length);

  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].includes("cmd LC_RPATH")) {
      continue;
    }

    for (
      let cursor = index + 1;
      cursor < Math.min(index + 5, lines.length);
      cursor += 1
    ) {
      const match = lines[cursor].match(/^\s*path\s+(.+?)\s+\(offset /);
      if (!match) {
        continue;
      }

      const rawRpath = match[1].trim();
      const resolvedRpath = await resolveDarwinDependencyReference(
        rawRpath,
        currentFile,
        executablePath,
      );
      if (!resolvedRpath) {
        break;
      }

      const resolvedCandidate = await resolveExistingPath(
        path.join(resolvedRpath, suffix),
      );
      if (resolvedCandidate) {
        return resolvedCandidate;
      }
      break;
    }
  }

  const fallbackCandidates = [
    path.join(path.dirname(currentFile), "..", "lib", path.basename(suffix)),
    path.join(path.dirname(executablePath), "..", "lib", path.basename(suffix)),
  ];

  for (const candidate of fallbackCandidates) {
    const resolvedCandidate = await resolveExistingPath(candidate);
    if (resolvedCandidate) {
      return resolvedCandidate;
    }
  }

  return undefined;
}

async function collectDarwinRuntimeLibraries(
  executablePath: string,
): Promise<string[]> {
  const pending = [await fsp.realpath(executablePath)];
  const scanned = new Set<string>();
  const collected = new Map<string, string>();

  while (pending.length > 0) {
    const currentFile = pending.shift()!;
    if (scanned.has(currentFile)) {
      continue;
    }
    scanned.add(currentFile);

    const output = await runCommandCapture("otool", ["-L", currentFile]);
    const lines = output.split(/\r?\n/).slice(1);
    for (const line of lines) {
      const dependencyReference = line.trim().split(" ")[0];
      if (!dependencyReference) {
        continue;
      }

      const resolvedDependency = await resolveDarwinDependencyReference(
        dependencyReference,
        currentFile,
        executablePath,
      );
      if (!resolvedDependency) {
        continue;
      }

      if (
        darwinSystemLibraryPrefixes.some((prefix) =>
          resolvedDependency.startsWith(prefix),
        )
      ) {
        continue;
      }

      rememberPortableDependency(collected, resolvedDependency);
      pending.push(resolvedDependency);
    }
  }

  return [...collected.values()].sort();
}

async function collectLinuxRuntimeLibraries(
  executablePath: string,
): Promise<string[]> {
  const pending = [await fsp.realpath(executablePath)];
  const scanned = new Set<string>();
  const collected = new Map<string, string>();

  while (pending.length > 0) {
    const currentFile = pending.shift()!;
    if (scanned.has(currentFile)) {
      continue;
    }
    scanned.add(currentFile);

    const output = await runCommandCapture("ldd", [currentFile]);
    const lines = output.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("linux-vdso")) {
        continue;
      }
      if (trimmed.includes("=> not found")) {
        throw new Error(
          `Portable Node bundling failed because a shared library was missing: ${trimmed}`,
        );
      }

      let dependencyPath: string | undefined;
      if (trimmed.includes("=>")) {
        const candidate = trimmed.split("=>")[1]?.trim().split(" ")[0];
        if (candidate?.startsWith("/")) {
          dependencyPath = candidate;
        }
      } else if (trimmed.startsWith("/")) {
        dependencyPath = trimmed.split(" ")[0];
      }

      const resolvedDependency = await resolveExistingPath(dependencyPath);
      if (!resolvedDependency) {
        continue;
      }

      if (
        linuxSystemLibraryPrefixes.some((prefix) =>
          resolvedDependency.startsWith(prefix),
        )
      ) {
        continue;
      }

      rememberPortableDependency(collected, resolvedDependency);
      pending.push(resolvedDependency);
    }
  }

  return [...collected.values()].sort();
}

async function preparePortableNodeBundle({
  stagingParent,
  upx,
  upxArgs,
  strip = true,
}: {
  stagingParent: string;
  upx: boolean;
  upxArgs: string[];
  strip?: boolean;
}): Promise<PortableNodeBundle> {
  const nodePath = await fsp.realpath(process.execPath);
  const bundleRoot = path.join(stagingParent, `.caxa-node-${randomToken(12)}`);
  const binDir = path.join(bundleRoot, "node_modules", ".bin");
  await ensureDir(binDir);

  if (process.platform === "win32") {
    const nodeDestination = path.join(binDir, path.basename(nodePath));
    await fsp.copyFile(nodePath, nodeDestination);
    await fsp.chmod(nodeDestination, 0o755);
    await setDeterministicFileTimes(nodeDestination);

    const libraries: string[] = [];
    for (const entry of await fsp.readdir(path.dirname(nodePath))) {
      if (!entry.toLowerCase().endsWith(".dll")) {
        continue;
      }
      const destinationPath = path.join(binDir, entry);
      await fsp.copyFile(
        path.join(path.dirname(nodePath), entry),
        destinationPath,
      );
      await setDeterministicFileTimes(destinationPath);
      libraries.push(`node_modules/.bin/${entry}`);
    }

    // Intentionally not UPX-compressing the Node executable: UPX must
    // decompress the whole binary into memory on every launch (slower cold
    // start, higher RSS) and breaks code signing / notarization while
    // triggering AV false positives. The zstd payload already compresses it on
    // disk. UPX is still applied to the small runtime stub in buildNativeOutput.
    // Nothing to strip either: Windows builds keep symbols in .pdb files.
    return { root: bundleRoot, stripped: false, libraries };
  }

  const wrapperName = path.basename(nodePath);
  const nodeRealDestination = path.join(binDir, `${wrapperName}-real`);
  const nodeLibDir = path.join(binDir, `${wrapperName}-libs`);
  await ensureDir(nodeLibDir);
  await fsp.copyFile(nodePath, nodeRealDestination);
  const stripped =
    strip &&
    (await stripPortableBinary(nodeRealDestination, nodePath, "executable"));
  await fsp.chmod(nodeRealDestination, 0o755);
  await setDeterministicFileTimes(nodeRealDestination);

  // See note above: the Node executable is deliberately left uncompressed.
  const runtimeLibraries =
    process.platform === "darwin"
      ? await collectDarwinRuntimeLibraries(nodePath)
      : await collectLinuxRuntimeLibraries(nodePath);

  const libraries: string[] = [];
  for (const libraryPath of runtimeLibraries) {
    const destinationPath = path.join(nodeLibDir, path.basename(libraryPath));
    await fsp.copyFile(libraryPath, destinationPath);
    if (strip) {
      await stripPortableBinary(destinationPath, libraryPath, "library");
    }
    await setDeterministicFileTimes(destinationPath);
    libraries.push(
      `node_modules/.bin/${wrapperName}-libs/${path.basename(libraryPath)}`,
    );
  }

  const envVariableName =
    process.platform === "darwin" ? "DYLD_LIBRARY_PATH" : "LD_LIBRARY_PATH";
  await fsp.writeFile(
    path.join(binDir, wrapperName),
    stripIndent`
      #!/usr/bin/env sh
      export CAXA_NODE_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
      export ${envVariableName}="$CAXA_NODE_DIR/${wrapperName}-libs${`$`}{${envVariableName}:+:${`$`}{${envVariableName}}}"
      exec "$CAXA_NODE_DIR/${wrapperName}-real" "$@"
    ` + "\n",
    { mode: 0o755 },
  );
  await setDeterministicFileTimes(path.join(binDir, wrapperName));

  return { root: bundleRoot, stripped, libraries };
}

async function appendDirectoryContentsToArchive(
  archive: ArchiveLike,
  root: string,
): Promise<void> {
  const files = await collectFiles(root, []);

  for (const file of files) {
    const absolutePath = path.join(root, file);
    archive.file(absolutePath, {
      name: normalizeArchivePath(file),
      stats: await fsp.stat(absolutePath),
    });
  }
}

async function copyDirectoryContents(
  source: string,
  destination: string,
): Promise<void> {
  const files = await collectFiles(source, []);

  for (const file of files) {
    const sourcePath = path.join(source, file);
    const destinationPath = path.join(destination, file);
    await copyEntry(sourcePath, destinationPath);
  }
}

async function validateOutput(output: string, force: boolean): Promise<void> {
  if ((await pathExists(output)) && !force)
    throw new Error(`Output already exists: ‘${output}’.`);
  if (process.platform === "win32" && !output.endsWith(".exe"))
    throw new Error("Windows executable must end in ‘.exe’.");

  await ensureDir(path.dirname(output));
  await removePath(output);
}

// A build's own output files, relative to the input. An output written into the
// input directory (`--input . --output my-app`) is still there from the
// previous build, and packing it would make the binary grow with every build.
async function ownOutputFiles(
  input: string,
  targets: readonly { output: string; metadataFile?: string }[],
): Promise<string[]> {
  const inputRealPath = await fsp.realpath(input);
  const own: string[] = [];
  for (const { output, metadataFile = "binary-metadata.json" } of targets) {
    for (const file of [
      path.resolve(output),
      path.resolve(path.dirname(output), metadataFile),
    ]) {
      const directory = await fsp
        .realpath(path.dirname(file))
        .catch(() => path.dirname(file));
      const relative = path.relative(
        inputRealPath,
        path.join(directory, path.basename(file)),
      );
      if (
        relative !== "" &&
        relative.split(path.sep)[0] !== ".." &&
        !path.isAbsolute(relative)
      ) {
        own.push(normalizeArchivePath(relative));
      }
    }
  }
  return own;
}

// Whether a file ends with the trailer of a binary that caxa built.
async function isCaxaBinary(file: string): Promise<boolean> {
  const handle = await fsp.open(file, "r");
  try {
    const { size } = await handle.stat();
    for (const [magic, length] of [
      [trailerMagic2, trailer2Size],
      [trailerMagic, trailerSize],
    ] as const) {
      const found = Buffer.alloc(magic.length);
      if (size > length) {
        await handle.read(found, 0, found.length, size - length);
        if (found.toString("latin1") === magic) {
          return true;
        }
      }
    }
    return false;
  } finally {
    await handle.close();
  }
}

// Other binaries built by caxa may be packed on purpose, so they are kept, but
// one left over from another build is easy to miss and adds its whole size.
async function warnAboutCaxaBinaries(
  input: string,
  files: readonly string[],
  commandFiles: ReadonlySet<string>,
): Promise<void> {
  for (const file of files) {
    if (commandFiles.has(file) || file.split("/").includes("node_modules")) {
      continue;
    }
    const source = path.join(input, file);
    const stat = await fsp.lstat(source);
    // Even the stub alone is larger than this.
    if (
      stat.isFile() &&
      stat.size > 256 * 1024 &&
      (await isCaxaBinary(source).catch(() => false))
    ) {
      console.warn(
        `caxa: packing ‘${file}’ (${(stat.size / 1e6).toFixed(1)} MB), which is itself a binary built by caxa. Use --exclude if it is left over from another build.`,
      );
    }
  }
}

async function collectFiles(
  input: string,
  exclude: readonly string[],
  commandFiles: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const files: string[] = [];
  await walkFiles(input, input, exclude, files);
  // Added after the walk, so a pruned directory cannot hide a command's file.
  const walked = new Set(files);
  for (const file of commandFiles) {
    if (!walked.has(file)) {
      console.log(
        `caxa: keeping ‘${file}’, which the command names, although it is excluded.`,
      );
      files.push(file);
    }
  }
  return files.sort((left, right) => left.localeCompare(right));
}

// Finds the installed package a `require(name)` from `fromDir` loads, the way
// Node does: `<dir>/node_modules/<name>` for `fromDir` and each directory above
// it, skipping directories that are themselves named node_modules. Several
// versions of one package can be installed side by side, so the name alone
// does not say which one a dependent gets. A candidate that is a symlink (a
// pnpm-style layout) resolves through its target. Directories are relative to
// the input; the search goes above it for packages Bun compiled from there.
async function resolveInstalledPackage(
  inputRealPath: string,
  fromDir: string,
  name: string,
  refsByDir: Map<string, string>,
): Promise<string | undefined> {
  const relativeToInput = (target: string) =>
    normalizeArchivePath(path.relative(inputRealPath, target));
  let dir = path.join(inputRealPath, fromDir);
  for (;;) {
    if (path.basename(dir) !== "node_modules") {
      const candidate = path.join(dir, "node_modules", name);
      const ref = refsByDir.get(relativeToInput(candidate));
      if (ref) {
        return ref;
      }
      const target = await fsp.realpath(candidate).catch(() => undefined);
      if (target) {
        const linked = refsByDir.get(relativeToInput(target));
        if (linked) {
          return linked;
        }
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

// The package.json of each package that Bun compiled a module of. These are
// recorded although their modules are not packed again, and even when the
// excludes leave the package out of the payload.
async function compiledPackageManifests(
  input: string,
  compiledInputs: readonly string[],
): Promise<string[]> {
  const found = new Map<string, boolean>();
  const isPackage = async (manifest: string) => {
    let known = found.get(manifest);
    if (known === undefined) {
      const pkg = await readJsonFile(path.join(input, manifest)).catch(
        () => undefined,
      );
      known = Boolean(pkg?.name && pkg?.version);
      found.set(manifest, known);
    }
    return known;
  };

  for (const file of compiledInputs) {
    let dir = path.posix.dirname(file);
    // Never past the package's own directory into the node_modules holding it.
    while (
      path.posix.basename(dir) !== "node_modules" &&
      !(
        path.posix.basename(dir).startsWith("@") &&
        path.posix.basename(path.posix.dirname(dir)) === "node_modules"
      )
    ) {
      const manifest = path.posix.join(dir, "package.json");
      if (
        (await isPackage(manifest)) ||
        dir === "." ||
        path.posix.basename(dir) === ".."
      ) {
        break;
      }
      dir = path.posix.dirname(dir);
    }
  }
  return [...found].filter(([, known]) => known).map(([manifest]) => manifest);
}

// The directory of the package.json each npm component was read from,
// relative to the input with forward slashes ("" for the input itself).
// writeMetadataFile uses it to attribute lazy members to their package.
const componentPackageDirs = new WeakMap<Component, string>();

async function collectMetadata(
  input: string,
  files: string[],
  runtime?: Component,
  compiledInputs: readonly string[] = [],
): Promise<{
  components: Component[];
  dependencies: DependencyGraphEntry[];
}> {
  const componentsWithRawDeps: Array<
    Component & {
      _rawDeps?: string[];
      _dir?: string;
    }
  > = [];
  const refsByDir = new Map<string, string>();

  if (runtime) {
    componentsWithRawDeps.push(runtime);
  }

  const manifests = new Set([
    ...files,
    ...(await compiledPackageManifests(input, compiledInputs)),
  ]);
  for (const file of manifests) {
    if (path.basename(file) !== "package.json") {
      continue;
    }

    try {
      const pkg = await readJsonFile(path.join(input, file));
      if (!pkg.name || !pkg.version) {
        continue;
      }

      let name = pkg.name;
      let namespace = "";
      if (name.startsWith("@")) {
        const parts = name.split("/");
        namespace = parts[0];
        name = parts[1];
      }

      let purl = "pkg:npm/";
      let bomRef = "pkg:npm/";
      if (namespace) {
        purl += `${encodeURIComponent(namespace)}/`;
        bomRef += `${namespace}/`;
      }
      purl += `${name}@${pkg.version}`;
      bomRef += `${name}@${pkg.version}`;
      const dir = path.posix
        .dirname(normalizeArchivePath(file))
        .replace(/^\.$/, "");
      refsByDir.set(dir, bomRef);

      const author = pkg.author;
      const authorString =
        author instanceof Object
          ? `${author.name}${author.email ? ` <${author.email}>` : ""}${
              author.url ? ` (${author.url})` : ""
            }`
          : author;

      componentsWithRawDeps.push({
        group: namespace,
        name,
        description: pkg.description,
        license: pkg.license,
        version: pkg.version,
        purl,
        "bom-ref": bomRef,
        author: authorString,
        // Installed optional and peer dependencies are as much a part of the
        // runtime graph as regular ones; ones that are not installed (another
        // platform's binaries, say) resolve to nothing and get no edge.
        _rawDeps: [
          ...new Set([
            ...Object.keys(pkg.dependencies ?? {}),
            ...Object.keys(pkg.optionalDependencies ?? {}),
            ...Object.keys(pkg.peerDependencies ?? {}),
          ]),
        ],
        _dir: dir,
      });
    } catch {
      // Ignore malformed package.json files.
    }
  }

  const dependencies: DependencyGraphEntry[] = [];
  const components: Component[] = [];
  const inputRealPath = await fsp.realpath(input);

  for (const component of componentsWithRawDeps) {
    const childRefs: string[] = [];
    for (const depName of component._rawDeps ?? []) {
      const resolvedRef = await resolveInstalledPackage(
        inputRealPath,
        component._dir ?? "",
        depName,
        refsByDir,
      );
      if (resolvedRef && !childRefs.includes(resolvedRef)) {
        childRefs.push(resolvedRef);
      }
    }

    const { _rawDeps, _dir, ...sanitizedComponent } = component;
    components.push(sanitizedComponent);
    if (_dir !== undefined) {
      componentPackageDirs.set(sanitizedComponent, _dir);
    }

    if (childRefs.length > 0) {
      dependencies.push({
        ref: component["bom-ref"],
        dependsOn: childRefs,
      });
    }
  }

  return { components, dependencies };
}

async function writeMetadataFile({
  input,
  output,
  metadataFile,
  components,
  dependencies,
  lazy = [],
  stub,
  properties = [],
}: {
  input: string;
  output: string;
  metadataFile: string;
  components: Component[];
  dependencies: DependencyGraphEntry[];
  lazy?: LazyMember[];
  stub?: string;
  properties?: Array<{ name: string; value: string }>;
}): Promise<void> {
  let parentComponent: Component = getParentComponent(input, output);
  parentComponent.properties?.push(...properties);
  if (lazy.length > 0 && stub !== undefined && !(await isWindowsStub(stub))) {
    ({ parentComponent, components } = recordLazyMembers(
      components,
      parentComponent,
      lazy,
    ));
  }
  await writeJsonFile(
    // A relative path is next to the output; an absolute one is used as is.
    path.resolve(path.dirname(output), metadataFile),
    {
      parentComponent,
      components,
      dependencies: withParentDependencies(
        parentComponent,
        components,
        dependencies,
      ),
    },
    0,
  );
}

// The binary contains every component that nothing else depends on: the app's
// own package and the runtime, plus anything installed that no package
// requires. Listing them under the parent connects the whole graph to it.
function withParentDependencies(
  parentComponent: Component,
  components: Component[],
  dependencies: DependencyGraphEntry[],
): DependencyGraphEntry[] {
  const required = new Set(dependencies.flatMap(({ dependsOn }) => dependsOn));
  const roots = [
    ...new Set(
      components
        .map((component) => component["bom-ref"])
        .filter((ref) => ref !== parentComponent["bom-ref"])
        .filter((ref) => !required.has(ref)),
    ),
  ];
  if (roots.length === 0) {
    return dependencies;
  }
  return [
    ...dependencies.filter(({ ref }) => ref !== parentComponent["bom-ref"]),
    { ref: parentComponent["bom-ref"], dependsOn: roots },
  ];
}

// A Windows stub extracts lazy members eagerly (a running exe cannot be
// replaced in place), so only Unix stubs ship placeholders.
async function isWindowsStub(stub: string): Promise<boolean> {
  const handle = await fsp.open(stub, "r");
  try {
    const head = Buffer.alloc(2);
    const { bytesRead } = await handle.read(head, 0, 2, 0);
    return bytesRead === 2 && head[0] === 0x4d && head[1] === 0x5a; // MZ
  } finally {
    await handle.close();
  }
}

// Until its first run a lazy member is a placeholder in the extracted app, so
// its bytes on disk are the stub's, not the member's. Each member is recorded
// as a `cdx:caxa:lazyMember` property, with its path relative to the package,
// on the component of the innermost package that contains it; members outside
// every package go on the parent component. Returns copies of the components
// it changes and leaves the shared list untouched, since batch targets write
// their metadata from one list.
function recordLazyMembers(
  components: Component[],
  parentComponent: Component,
  lazy: LazyMember[],
): { components: Component[]; parentComponent: Component } {
  // Innermost package first, so a nested node_modules package wins over the
  // package it is installed in.
  const owners = components
    .filter((component) => componentPackageDirs.has(component))
    .map((component) => ({
      component,
      dir: componentPackageDirs.get(component) ?? "",
    }))
    .sort((left, right) => right.dir.length - left.dir.length);
  const membersByOwner = new Map<Component, string[]>();
  for (const { path: member } of lazy) {
    const owner = owners.find(
      ({ dir }) => dir === "" || member.startsWith(`${dir}/`),
    );
    const key = owner?.component ?? parentComponent;
    const relative = owner?.dir ? member.slice(owner.dir.length + 1) : member;
    membersByOwner.set(key, [...(membersByOwner.get(key) ?? []), relative]);
  }
  const withMembers = (component: Component): Component => {
    const members = membersByOwner.get(component);
    if (!members) {
      return component;
    }
    return {
      ...component,
      properties: [
        ...(component.properties ?? []),
        ...members.map((value) => ({ name: "cdx:caxa:lazyMember", value })),
      ],
    };
  };
  return {
    components: components.map(withMembers),
    parentComponent: withMembers(parentComponent),
  };
}

// Completes the Node runtime component once the bundle exists. A stripped
// executable lost its symbol table (see stripPortableBinary), so its bytes, and
// on macOS its signature, differ from the release it was copied from; that is
// recorded as `cdx:caxa:stripped`. Every shared library copied next to Node
// ships in the app, so each becomes a nested component, named by its path in
// the app. What the build host happens to have loaded is not listed: it ships
// nothing, and the target provides its own system libraries.
function recordNodeBundle(
  components: Component[],
  { stripped, libraries }: { stripped: boolean; libraries: string[] },
): void {
  const runtime = components.find((component) =>
    component.purl?.startsWith("pkg:generic/nodejs/node@"),
  );
  if (!runtime) {
    return;
  }
  if (stripped) {
    runtime.properties?.push({ name: "cdx:caxa:stripped", value: "true" });
  }
  const shipped = libraries.map((library) => {
    const purl = genericPurl({
      name: path.posix.basename(library),
      subpath: library,
    });
    return {
      group: undefined,
      name: path.posix.basename(library),
      type: "library",
      scope: "required",
      purl,
      "bom-ref": bomRefFor(purl),
      properties: [{ name: "internal:is_shared_library", value: "true" }],
    };
  });
  if (shipped.length) {
    runtime.components = [...(runtime.components ?? []), ...shipped];
  }
}

// Only framed v2 zstd payloads have an index the stub can skip frames with.
function isFramedPayload(
  compression: PayloadCompression,
  payloadFormat: PayloadFormat,
): boolean {
  return (
    compression === "zstd" && payloadFormat === "v2" && zstdWorkerCount() > 0
  );
}

// CAXA_LAZY lets a build script pass lazy globs without new flags: newline-
// or comma-separated, appended to the --lazy values.
function lazyPatternsFromEnv(): string[] {
  return (process.env.CAXA_LAZY ?? "")
    .split(/[\n,]/)
    .map((pattern) => pattern.trim())
    .filter((pattern) => pattern.length > 0);
}

// CAXA_LAZY_AUTO=1 turns --lazy-auto on without a new flag, so a build script
// can enable it per environment.
function lazyAutoFromEnv(): boolean {
  const value = process.env.CAXA_LAZY_AUTO;
  return value !== undefined && value !== "" && value !== "0";
}

// A placeholder is a copy of the stub, a few hundred KB; lazy members smaller
// than this cost disk instead of saving it.
const LAZY_SMALL_MEMBER = 1024 * 1024;

// Shared libraries and native addons are loaded by reading them, which a
// placeholder cannot serve.
const sharedLibraryName = /\.(so(\.\d+)*|dylib|dll|node)$/i;

// Until its first run a lazy member is a placeholder with the stub's bytes, so
// it must be executed, never read. Only native executables (ELF, Mach-O
// executables and universal binaries, PE) and #! scripts with an exec bit
// qualify; data files that merely carry an exec bit (checksums, SBOMs) and
// shared libraries do not. Windows records no exec bits, so on a Windows build
// host the header alone decides. `nativeOnly` (the --lazy-auto rule) also
// rejects #! scripts: an interpreter reads them (`node cli.js`, `sh run.sh`,
// require()), and npm gives every package "bin" script an exec bit.
async function isLazyEligible(
  file: string,
  stats: Stats,
  nativeOnly = false,
): Promise<boolean> {
  const executable = process.platform === "win32" || (stats.mode & 0o111) !== 0;
  if (!stats.isFile() || !executable || sharedLibraryName.test(file)) {
    return false;
  }
  const head = Buffer.alloc(20);
  const handle = await fsp.open(file, "r");
  try {
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    if (bytesRead < 4) {
      return false;
    }
  } finally {
    await handle.close();
  }
  if (head[0] === 0x23 && head[1] === 0x21) {
    return !nativeOnly; // #!
  }
  if (head[0] === 0x4d && head[1] === 0x5a) {
    return true; // MZ (PE)
  }
  const magic = head.readUInt32BE(0);
  if (magic === 0x7f454c46) {
    // ELF: ET_EXEC or ET_DYN (PIE executables), in the file's byte order.
    const type = head[5] === 2 ? head.readUInt16BE(16) : head.readUInt16LE(16);
    return type === 2 || type === 3;
  }
  if (magic === 0xcffaedfe || magic === 0xcefaedfe) {
    return head.readUInt32LE(12) === 2; // little-endian Mach-O, MH_EXECUTE
  }
  if (magic === 0xfeedfacf || magic === 0xfeedface) {
    return head.readUInt32BE(12) === 2; // big-endian Mach-O, MH_EXECUTE
  }
  if (magic === 0xcafebabe || magic === 0xcafebabf) {
    // Universal binary; Java class files share the magic but carry their
    // version where the architecture count is.
    const count = head.readUInt32BE(4);
    return count > 0 && count < 20;
  }
  return false;
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

// Picks the lazy members, sorted by path. Only executables qualify (see
// isLazyEligible); other matches are packed normally and listed. A --lazy
// pattern that matches no executable fails the build. A CAXA_LAZY pattern that
// matches none is only reported, because one environment is applied to every
// target and slim targets lack some files.
//
// With `auto` (--lazy-auto / CAXA_LAZY_AUTO), every native executable of at
// least LAZY_SMALL_MEMBER is added on top of the pattern matches; #! scripts
// need an explicit --lazy glob. `commandFiles` holds the input files that any
// target's command names (see resolveCommandFiles); they stay eager — the
// executable, or its first run would exec a placeholder instead of the app,
// and the arguments, which the executable may read. The bundled Node runtime
// is not among `files`, so it can never be selected here.
async function selectLazyMembers({
  input,
  files,
  patterns,
  framed,
  output,
  auto = false,
  commandFiles = new Set(),
}: {
  input: string;
  files: string[];
  patterns: string[];
  framed: boolean;
  output: string;
  auto?: boolean;
  commandFiles?: ReadonlySet<string>;
}): Promise<string[]> {
  const envPatterns = lazyPatternsFromEnv();
  const envAuto = lazyAutoFromEnv();
  if (patterns.length === 0 && envPatterns.length === 0 && !auto && !envAuto) {
    return [];
  }
  if (!framed) {
    if (patterns.length > 0) {
      throw new Error(
        `--lazy requires the v2 payload format with zstd frames, which ‘${output}’ does not use.`,
      );
    }
    if (auto) {
      throw new Error(
        `--lazy-auto requires the v2 payload format with zstd frames, which ‘${output}’ does not use.`,
      );
    }
    if (envPatterns.length > 0) {
      console.warn(
        `caxa: CAXA_LAZY ignored for ‘${output}’: lazy members require the v2 payload format with zstd frames.`,
      );
    }
    if (envAuto) {
      console.warn(
        `caxa: CAXA_LAZY_AUTO ignored for ‘${output}’: lazy members require the v2 payload format with zstd frames.`,
      );
    }
    return [];
  }

  const all = [
    ...patterns.map((pattern) => ({ pattern, fromEnv: false })),
    ...envPatterns.map((pattern) => ({ pattern, fromEnv: true })),
  ];
  const lazy: string[] = [];
  const autoSelected = new Set<string>();
  const packedNormally: string[] = [];
  const matched = new Set<(typeof all)[number]>();
  for (const file of files) {
    const hits = all.filter(({ pattern }) => matchesGlobCompat(file, pattern));
    if (hits.length === 0) {
      continue;
    }
    const absPath = path.join(input, file);
    if (await isLazyEligible(absPath, await fsp.lstat(absPath))) {
      lazy.push(file);
      for (const hit of hits) {
        matched.add(hit);
      }
    } else {
      packedNormally.push(file);
    }
  }
  // Auto members are added on top of the pattern matches, so a --lazy glob
  // keeps its semantics (including the unmatched-pattern failure) untouched.
  if (auto || envAuto) {
    const patternLazy = new Set(lazy);
    for (const file of files) {
      if (patternLazy.has(file) || commandFiles.has(file)) {
        continue;
      }
      const absPath = path.join(input, file);
      const stats = await fsp.lstat(absPath);
      if (
        stats.size >= LAZY_SMALL_MEMBER &&
        (await isLazyEligible(absPath, stats, true))
      ) {
        lazy.push(file);
        autoSelected.add(file);
      }
    }
  }

  const unmatched = all.filter((entry) => !matched.has(entry));
  const failing = unmatched.filter(({ fromEnv }) => !fromEnv);
  if (failing.length > 0) {
    throw new Error(
      `--lazy pattern matches no executable: ${failing.map(({ pattern }) => `‘${pattern}’`).join(", ")}.`,
    );
  }
  for (const { pattern } of unmatched) {
    console.warn(
      `caxa: CAXA_LAZY pattern ‘${pattern}’ matches no executable in ‘${input}’.`,
    );
  }
  lazy.sort(compareCodeUnits);
  for (const file of lazy) {
    if ((await fsp.lstat(path.join(input, file))).size < LAZY_SMALL_MEMBER) {
      console.warn(
        `caxa: lazy member ‘${file}’ is smaller than its placeholder (a copy of the stub) will be.`,
      );
    }
  }
  if (lazy.length > 0) {
    console.log(`caxa: lazy members (${lazy.length}):`);
    for (const file of lazy) {
      if (autoSelected.has(file)) {
        const { size } = await fsp.lstat(path.join(input, file));
        console.log(`  ${file} (auto, ${size} bytes)`);
      } else {
        console.log(`  ${file}`);
      }
    }
  }
  if (packedNormally.length > 0) {
    console.log(
      `caxa: matched by lazy patterns but packed normally (not executables) (${packedNormally.length}):`,
    );
    for (const file of packedNormally) {
      console.log(`  ${file}`);
    }
  }
  return lazy;
}

async function createPayloadArchive({
  input,
  files,
  destination,
  includeNode,
  compression,
  payloadFormat,
  upx,
  upxArgs,
  lazy = [],
  stripNode = true,
  addedRoot,
}: {
  input: string;
  files: string[];
  destination: string;
  // A directory caxa filled, whose content joins the app (the Bun executable).
  addedRoot?: string;
  includeNode: boolean;
  compression: PayloadCompression;
  payloadFormat: PayloadFormat;
  upx: boolean;
  upxArgs: string[];
  lazy?: string[];
  stripNode?: boolean;
}): Promise<{
  size: number;
  index: Buffer | null;
  lazy: LazyMember[];
  aligned: AlignedFrame[];
  nodeStripped: boolean;
  nodeLibraries: string[];
}> {
  const archive = new TarArchive();
  // Native zstd payloads default to v2: fixed-size frames ending on tar entry
  // boundaries, so the stub can decode and extract them in parallel. The v1
  // single-stream payload remains available via --payload-format v1 (and is
  // the only format for gzip payloads).
  const framed = isFramedPayload(compression, payloadFormat);
  if (lazy.length > 0 && !framed) {
    throw new Error("Lazy members require a framed v2 zstd payload.");
  }
  const lazySet = new Set(lazy);
  // Lazy frames are compressed alongside the hot stream, into their own file,
  // so a large member does not become a serial tail of the build.
  const lazyPath = `${destination}.lazy`;
  const lazyResult =
    lazy.length > 0
      ? compressLazyFrames({ input, destination: lazyPath, lazy })
      : undefined;
  // Settled below; this only keeps an early failure from going unhandled.
  lazyResult?.catch(() => {});
  let payloadResult:
    | Promise<{ size: number; index: Buffer | null; aligned: AlignedFrame[] }>
    | undefined;
  let completion: Promise<unknown>;
  if (framed) {
    payloadResult = compressStreamInFrames({
      archive,
      destination,
      params: zstdCompressOptions().params,
      frameSize: zstdFrameBytes(),
      workers: zstdWorkerCount(),
      alignLarge: true,
    });
    completion = payloadResult;
  } else {
    completion = stream.pipeline(
      archive,
      compression === "zstd"
        ? createZstdCompress(zstdCompressOptions())
        : createGzip({ level: 9 }),
      createWriteStream(destination),
    );
  }

  archive.on("warning", (warning) => {
    if ((warning as NodeJS.ErrnoException).code !== "ENOENT") {
      archive.emit("error", warning);
    }
  });

  const tempPathsCleanup: string[] = [];
  let nodeStripped = false;
  let nodeLibraries: string[] = [];

  for (const file of files) {
    if (lazySet.has(file)) {
      continue;
    }
    const absPath = path.join(input, file);
    const name = normalizeArchivePath(file);
    const stats = await fsp.lstat(absPath);
    if (stats.isSymbolicLink()) {
      const linkTarget = await fsp.readlink(absPath);
      // archiver's symlink() stamps entries with the build time, so the
      // payload bytes and the content-addressed identifier would differ on
      // every build. append() with an explicit date keeps the payload
      // deterministic; the header mode default matches symlink().
      archive.append(Buffer.alloc(0), {
        name,
        type: "symlink",
        linkname: linkTarget,
        date: stats.mtime,
      });
    } else {
      archive.file(absPath, { name, stats });
    }
  }

  if (addedRoot !== undefined) {
    await appendDirectoryContentsToArchive(archive, addedRoot);
  }

  if (includeNode) {
    const bundle = await preparePortableNodeBundle({
      stagingParent: path.dirname(destination),
      upx,
      upxArgs,
      strip: stripNode,
    });
    tempPathsCleanup.push(bundle.root);
    nodeStripped = bundle.stripped;
    nodeLibraries = bundle.libraries;
    await appendDirectoryContentsToArchive(archive, bundle.root);
  }

  try {
    await archive.finalize();
    await completion;
  } catch (error) {
    await lazyResult?.catch(() => {});
    await removePath(lazyPath);
    throw error;
  } finally {
    for (const tempPath of tempPathsCleanup) {
      await removePath(tempPath);
    }
  }

  if (!framed) {
    return {
      size: (await fsp.stat(destination)).size,
      index: null,
      lazy: [],
      aligned: [],
      nodeStripped,
      nodeLibraries,
    };
  }
  const hot = await payloadResult!;
  if (!lazyResult) {
    return {
      size: hot.size,
      index: hot.index,
      lazy: [],
      aligned: hot.aligned,
      nodeStripped,
      nodeLibraries,
    };
  }
  try {
    const tail = await lazyResult;
    await appendFile(lazyPath, destination);
    // Lazy frame offsets and numbers follow the hot frames.
    const hotFrames = hot.index!.length / indexEntrySize;
    for (let i = 0; i < tail.index.length; i += indexEntrySize) {
      tail.index.writeBigUInt64LE(
        tail.index.readBigUInt64LE(i) + BigInt(hot.size),
        i,
      );
    }
    return {
      size: hot.size + tail.size,
      index: Buffer.concat([hot.index!, tail.index]),
      lazy: tail.members.map((member) => ({
        ...member,
        frame: hotFrames + member.frame,
      })),
      aligned: hot.aligned,
      nodeStripped,
      nodeLibraries,
    };
  } finally {
    await removePath(lazyPath);
  }
}

// Lazy members go after the hot frames, sorted by path, one entry (with its
// pax/long-name records) per frame, so the stub can skip them on a cold start
// and decode each one on its own later. The footer records every member's
// frame, the sha256 of that frame's compressed bytes and, for a long member,
// the frame's parts. Offsets and frame numbers here are relative to the first
// lazy frame.
async function compressLazyFrames({
  input,
  destination,
  lazy,
}: {
  input: string;
  destination: string;
  lazy: string[];
}): Promise<{ size: number; index: Buffer; members: LazyMember[] }> {
  const archive = new TarArchive();
  const result = compressStreamInFrames({
    archive,
    destination,
    params: zstdCompressOptions().params,
    frameSize: zstdFrameBytes(),
    workers: zstdWorkerCount(),
    entryPerFrame: true,
    hashFrames: true,
  });
  // Unlike the hot stream, a missing lazy member is an error: every member
  // must own exactly one frame.
  archive.on("warning", (warning) => archive.emit("error", warning));
  const members: LazyMember[] = [];
  for (const file of lazy) {
    const absPath = path.join(input, file);
    const name = normalizeArchivePath(file);
    const stats = await fsp.lstat(absPath);
    archive.file(absPath, { name, stats });
    members.push({
      path: name,
      frame: members.length,
      mode: stats.mode & 0o7777,
      size: stats.size,
      sha256: "",
    });
  }
  await archive.finalize();
  const { size, index, hashes, parts } = await result;
  if (hashes.length !== members.length) {
    throw new Error(
      `Expected ${members.length} lazy frames, produced ${hashes.length}.`,
    );
  }
  members.forEach((member, i) => {
    member.sha256 = hashes[i];
    if (parts[i]) {
      member.parts = parts[i];
    }
  });
  return { size, index, members };
}

async function appendFile(source: string, destination: string): Promise<void> {
  await stream.pipeline(
    createReadStream(source),
    createWriteStream(destination, { flags: "a" }),
  );
}

// `lazy` and `aligned` are only written when there are lazy members or large
// hot files, so other footers stay byte-identical to earlier builds. Stubs
// that predate them ignore the fields and extract every frame with tar.
function createFooterBuffer({
  identifier,
  command,
  uncompressionMessage,
  compression,
  lazy,
  aligned,
}: {
  identifier: string;
  command: string[];
  uncompressionMessage?: string;
  compression: PayloadCompression;
  lazy: LazyMember[];
  aligned: AlignedFrame[];
}): Buffer {
  return Buffer.from(
    JSON.stringify({
      identifier,
      command,
      uncompressionMessage,
      compression,
      ...(lazy.length > 0 ? { lazy } : {}),
      ...(aligned.length > 0 ? { aligned } : {}),
    }),
    "utf8",
  );
}

function createTrailerBuffer({
  payloadOffset,
  payloadSize,
  footerSize,
}: {
  payloadOffset: number;
  payloadSize: number;
  footerSize: number;
}): Buffer {
  const trailer = Buffer.alloc(trailerSize);
  trailer.write(trailerMagic, 0, "utf8");
  trailer.writeBigUInt64LE(BigInt(payloadOffset), 8);
  trailer.writeBigUInt64LE(BigInt(payloadSize), 16);
  trailer.writeBigUInt64LE(BigInt(footerSize), 24);
  return trailer;
}

// v2 adds the frame index location to the trailer.
function createTrailer2Buffer({
  payloadOffset,
  payloadSize,
  footerSize,
  indexOffset,
  indexSize,
}: {
  payloadOffset: number;
  payloadSize: number;
  footerSize: number;
  indexOffset: number;
  indexSize: number;
}): Buffer {
  const trailer = Buffer.alloc(trailer2Size);
  trailer.write(trailerMagic2, 0, "utf8");
  trailer.writeBigUInt64LE(BigInt(payloadOffset), 8);
  trailer.writeBigUInt64LE(BigInt(payloadSize), 16);
  trailer.writeBigUInt64LE(BigInt(footerSize), 24);
  trailer.writeBigUInt64LE(BigInt(indexOffset), 32);
  trailer.writeBigUInt64LE(BigInt(indexSize), 40);
  return trailer;
}

async function buildNativeOutput({
  output,
  force,
  metadataFile,
  identifier,
  command,
  uncompressionMessage,
  compression,
  input,
  components,
  dependencies,
  stub,
  upx,
  upxArgs,
  payloadPath,
  payloadSize,
  payloadIndex,
  lazy,
  aligned,
  properties,
}: {
  output: string;
  force: boolean;
  metadataFile: string;
  identifier: string;
  command: string[];
  uncompressionMessage?: string;
  compression: PayloadCompression;
  input: string;
  components: Component[];
  dependencies: DependencyGraphEntry[];
  stub: string;
  upx: boolean;
  upxArgs: string[];
  payloadPath: string;
  payloadSize: number;
  payloadIndex: Buffer | null;
  lazy: LazyMember[];
  aligned: AlignedFrame[];
  properties: PayloadPlan["properties"];
}): Promise<void> {
  await validateOutput(output, force);
  if (!(await pathExists(stub))) {
    throw new Error(
      `Stub not found (your operating system / architecture may be unsupported): ‘${stub}’`,
    );
  }
  await writeMetadataFile({
    input,
    output,
    metadataFile,
    components,
    dependencies,
    lazy,
    stub,
    properties,
  });

  await fsp.copyFile(stub, output);
  await fsp.chmod(output, 0o755);
  if (upx) {
    await runUpx(output, normalizeUpxArgs(upxArgs));
  }

  await fsp.appendFile(output, archiveSeparator);
  const payloadOffset = (await fsp.stat(output)).size;
  await appendFile(payloadPath, output);

  const footer = createFooterBuffer({
    identifier,
    command,
    uncompressionMessage,
    compression,
    lazy,
    aligned,
  });
  if (payloadIndex) {
    const indexOffset = payloadOffset + payloadSize;
    await fsp.appendFile(output, payloadIndex);
    await fsp.appendFile(output, footer);
    await fsp.appendFile(
      output,
      createTrailer2Buffer({
        payloadOffset,
        payloadSize,
        footerSize: footer.length,
        indexOffset,
        indexSize: payloadIndex.length,
      }),
    );
  } else {
    await fsp.appendFile(output, footer);
    await fsp.appendFile(
      output,
      createTrailerBuffer({
        payloadOffset,
        payloadSize,
        footerSize: footer.length,
      }),
    );
  }
}

/**
 * Build a `pkg:generic` purl via cdx-purl so the result is guaranteed to satisfy
 * the Package URL spec. Names such as `libstdc++.so.6` need percent-encoding and
 * subpaths must be relative, both of which cdx-purl handles.
 */
function genericPurl({
  namespace,
  name,
  version,
  subpath,
}: {
  namespace?: string;
  name: string;
  version?: string;
  subpath?: string;
}) {
  return build({
    type: "generic",
    namespace: namespace || null,
    name,
    version: version || null,
    // A purl subpath is relative to the package root by definition, so leading
    // slashes, a Windows drive letter (`C:`) and backslashes must all be
    // normalized away. On Windows, `process.report.sharedObjects` reports paths
    // such as `C:\Windows\System32\kernel32.dll`; without this normalization
    // cdx-purl rejects the subpath as absolute (E_INVALID_SUBPATH).
    subpath: subpath
      ? subpath
          .replace(/\\/g, "/")
          .replace(/^[A-Za-z]:[\\/]?/, "")
          .replace(/^\/+/, "")
      : null,
  });
}

/**
 * The build architecture and platform. These used to be emitted as purl
 * qualifiers, but `arch` and `platform` are not valid qualifiers for the
 * `generic` type — only `checksum`, `download_url`, `repository_url` and
 * `vcs_url` are — so they are carried as properties instead.
 */
/**
 * bom-refs are opaque identifiers, and the established convention across cdxgen
 * is the decoded purl — `pkg:generic/@cdxgen/caxa@3.1.0` rather than the
 * percent-encoded `%40cdxgen`. Uniqueness is what matters, and decoding preserves
 * it.
 */
function bomRefFor(purl: string) {
  return decodeURIComponent(purl);
}

function buildTargetProperties() {
  return [
    { name: "cdx:caxa:arch", value: arch() },
    { name: "cdx:caxa:platform", value: platform() },
  ];
}

export function getParentComponent(input: string, output: string) {
  if (!existsSync(path.join(input, "package.json"))) {
    const parentName = path.basename(output).replace(path.extname(output), "");
    const purl = genericPurl({ name: parentName });
    return {
      group: "",
      name: parentName,
      version: undefined,
      purl,
      "bom-ref": bomRefFor(purl),
      properties: buildTargetProperties(),
      type: "application",
    };
  }
  const packageJsonAsString = readFileSync(
    path.join(input, "package.json"),
    "utf-8",
  );
  const packageJson = JSON.parse(packageJsonAsString);
  const name = packageJson.name;
  const version = packageJson.version;
  const author = packageJson.author;
  const authorString =
    author instanceof Object
      ? `${author.name}${author.email ? ` <${author.email}>` : ""}${
          author.url ? ` (${author.url})` : ""
        }`
      : author;
  // Scoped npm names such as `@cdxgen/cdxgen` map onto a purl namespace and name.
  const scopeSeparator = name.startsWith("@") ? name.indexOf("/") : -1;
  const purl = genericPurl({
    namespace: scopeSeparator > -1 ? name.slice(0, scopeSeparator) : undefined,
    name: scopeSeparator > -1 ? name.slice(scopeSeparator + 1) : name,
    version,
  });
  return {
    group: "",
    name,
    version,
    purl,
    "bom-ref": bomRefFor(purl),
    properties: buildTargetProperties(),
    description: packageJson.description,
    license: packageJson.license,
    author: authorString,
    type: "application",
  };
}

/**
 * Get information about the runtime.
 *
 * @returns {Object} Object containing the name and version of the runtime
 */
export function getRuntimeInformation() {
  const runtimeInfo: any = {
    group: undefined,
    name: undefined,
    version: undefined,
    purl: undefined,
    bomRef: undefined,
    scope: "required",
    properties: [
      {
        name: "internal:is_executable",
        value: "true",
      },
    ],
  };
  // @ts-ignore
  if (globalThis.Deno?.version?.deno) {
    runtimeInfo.name = "deno";
    // @ts-ignore
    runtimeInfo.version = globalThis.Deno.version.deno;
    runtimeInfo.purl = genericPurl({
      namespace: "denoland",
      name: runtimeInfo.name,
      version: runtimeInfo.version,
    });
    runtimeInfo["bom-ref"] = runtimeInfo.purl;
    runtimeInfo.cpe = `cpe:2.3:a:deno:deno:${runtimeInfo.version}:*:*:*:-:*:*:*`;
    // @ts-ignore
  } else if (globalThis.Bun?.version) {
    runtimeInfo.name = "bun";
    // @ts-ignore
    runtimeInfo.version = globalThis.Bun.version;
    runtimeInfo.purl = genericPurl({
      namespace: "oven-sh",
      name: runtimeInfo.name,
      version: runtimeInfo.version,
    });
    runtimeInfo["bom-ref"] = runtimeInfo.purl;
  } else if (globalThis.process?.versions?.node) {
    runtimeInfo.name = "node";
    runtimeInfo.version = globalThis.process.versions.node;
    runtimeInfo.purl = genericPurl({
      namespace: "nodejs",
      name: runtimeInfo.name,
      version: runtimeInfo.version,
    });
    runtimeInfo["bom-ref"] = runtimeInfo.purl;
    runtimeInfo.cpe = `cpe:2.3:a:nodejs:node.js:${runtimeInfo.version}:*:*:*:-:*:*:*`;
    const report = process.report.getReport();
    // @ts-ignore
    const nodeSourceUrl = report?.header?.release?.sourceUrl;
    if (nodeSourceUrl) {
      runtimeInfo.externalReferences = [
        {
          url: nodeSourceUrl,
          type: "source-distribution",
          comment: "Node.js release url",
        },
      ];
    }
    // Collect the bundled components in node.js
    // @ts-ignore
    if (report?.header?.componentVersions) {
      const nodeBundledComponents = [];
      for (const [name, version] of Object.entries(
        // @ts-ignore
        report.header.componentVersions,
      )) {
        // `modules` and `napi` are ABI versions, not components, and a
        // dependency the build left out reports an empty version.
        if (["node", "modules", "napi"].includes(name) || !version) {
          continue;
        }
        // Compiled into the Node executable (or, for a Node built against
        // shared system libraries, bundled next to it), so it ships.
        const apkg = {
          name,
          version,
          description: `Bundled with Node.js ${runtimeInfo.version}`,
          type: "library",
          scope: "required",
          purl: genericPurl({ name, version: version as string }),
          "bom-ref": bomRefFor(
            genericPurl({ name, version: version as string }),
          ),
        };
        if (nodeSourceUrl) {
          // @ts-ignore
          apkg.externalReferences = [
            {
              url: nodeSourceUrl,
              type: "source-distribution",
              comment: "Node.js release url",
            },
          ];
        }
        nodeBundledComponents.push(apkg);
      }
      if (nodeBundledComponents.length) {
        runtimeInfo.components = nodeBundledComponents;
      }
    }
  }
  return runtimeInfo;
}

// What Bun's `process.versions` lists besides the libraries linked into it: its
// own version, ABI numbers, versions it claims for Node compatibility, the
// libraries its own code replaces (Bun's BunProcess.cpp and LICENSE.md mark
// them "not linked"), and the Zig commit it was ported from.
const notBuiltIntoBun = new Set([
  "ares",
  "bun",
  "llhttp",
  "mimalloc",
  "modules",
  "napi",
  "node",
  "openssl",
  "typescript",
  "unicode",
  "uv",
  "v8",
  "zig",
  "zlib",
  "zstd",
]);

// Libraries linked into a Bun release that its `process.versions` leaves out,
// from scripts/build/deps/ of that release. A release without an entry gets
// only what it reports.
const unreportedBunLibraries: Record<string, Record<string, string>> = {
  "1.5.0": {
    highway: "2607d3b5b0113992fe84d3848859eae13b3b52c1",
    lsqpack: "91567706c41c0d97ab8dc576873ecd472d7869fa",
    lsquic: "f52c00172e04f9b889ab9e28d21e5d1805133cfb",
    "rust-argon2": "ed81866f163f0c7026aa6fd8388adf37242eb32a",
  },
};

// The Bun that compiled the executable, with the libraries linked into it. On
// macOS ICU and SQLite are the system's.
function bunRuntimeInformation(bun: BunInfo): Component {
  const purl = genericPurl({
    namespace: "oven-sh",
    name: "bun",
    version: bun.version,
  });
  const fromSystem = process.platform === "darwin" ? ["icu", "sqlite"] : [];
  const libraries = Object.entries({
    ...bun.versions,
    ...unreportedBunLibraries[bun.version],
  })
    .filter(
      ([name, version]) =>
        version && !notBuiltIntoBun.has(name) && !fromSystem.includes(name),
    )
    .map(([name, version]) => {
      const libraryPurl = genericPurl({ name, version });
      return {
        group: undefined,
        name,
        version,
        description: `Built into Bun ${bun.version}`,
        type: "library",
        scope: "required",
        purl: libraryPurl,
        "bom-ref": bomRefFor(libraryPurl),
      };
    });
  return {
    group: undefined,
    name: "bun",
    version: bun.version,
    purl,
    "bom-ref": bomRefFor(purl),
    scope: "required",
    properties: [{ name: "internal:is_executable", value: "true" }],
    components: libraries,
  };
}

// One output's runtime settings, with its own values over the shared ones.
interface ResolvedRuntime {
  runtime: Runtime;
  command: string[];
  bun?: { mode: BunMode; entry: string; args: readonly string[] };
  direct: boolean;
}

const bunExecutableName = () =>
  process.platform === "win32" ? "main.exe" : "main";

function requestedRuntime({
  runtime,
  includeNode,
}: RuntimeOptions): Runtime | undefined {
  if (runtime !== undefined && !["node", "bun", "none"].includes(runtime)) {
    throw new Error(
      `Unsupported runtime ‘${runtime}’. Expected 'node', 'bun' or 'none'.`,
    );
  }
  if (includeNode === undefined) {
    return runtime;
  }
  if (runtime !== undefined && runtime !== (includeNode ? "node" : "none")) {
    throw new Error(
      `--no-include-node (includeNode: false) means --runtime none, so it cannot be used with --runtime ${runtime}.`,
    );
  }
  return includeNode ? "node" : "none";
}

function resolveRuntime(
  target: RuntimeOptions & { command?: string[] },
  shared: RuntimeOptions = {},
): ResolvedRuntime {
  const runtime =
    requestedRuntime(target) ?? requestedRuntime(shared) ?? "node";
  let command = target.command ?? [];
  const direct = target.direct ?? shared.direct ?? false;

  if (runtime !== "bun") {
    if (direct) {
      throw new Error("‘direct’ needs --runtime bun.");
    }
    for (const name of ["bunMode", "entry", "bunBuildArgs"] as const) {
      if (target[name] !== undefined) {
        throw new Error(`‘${name}’ needs --runtime bun.`);
      }
    }
    if (command.length === 0) {
      throw new Error("Missing required argument ‘command’.\n");
    }
    return { runtime, command, direct };
  }

  const mode = target.bunMode ?? shared.bunMode ?? "bytecode";
  if (mode !== "aot" && mode !== "bytecode") {
    throw new Error(
      `Unsupported Bun mode ‘${mode}’. Expected 'aot' or 'bytecode'.`,
    );
  }
  const entry = target.entry ?? shared.entry;
  if (!entry) {
    throw new Error("--runtime bun needs --entry, the file to compile.");
  }
  const args = target.bunBuildArgs ?? shared.bunBuildArgs ?? [];
  validateBunBuildArgs(args);
  if (direct) {
    if (command.length > 0) {
      throw new Error(
        "--direct takes no command: the output is the executable itself.",
      );
    }
  } else if (command.length === 0) {
    command = [`{{caxa}}/app/${bunExecutableName()}`];
  }
  return { runtime, command, bun: { mode, entry, args }, direct };
}

// Rejects options that only shape a stub or payload, which --direct has not.
function assertNoPayloadOptions(
  output: string,
  options: Record<string, unknown>,
): void {
  if (output.endsWith(".sh") || output.endsWith(".app")) {
    throw new Error(`--direct cannot write ‘${output}’, only an executable.`);
  }
  for (const [name, value] of Object.entries(options)) {
    const given = Array.isArray(value) ? value.length > 0 : Boolean(value);
    if (given) {
      throw new Error(
        `‘${name}’ cannot be used with --direct, which writes no stub or payload.`,
      );
    }
  }
}

async function writeDirectOutput({
  input,
  output,
  force,
  metadataFile,
  plan,
}: {
  input: string;
  output: string;
  force: boolean;
  metadataFile: string;
  plan: PayloadPlan;
}): Promise<void> {
  await validateOutput(output, force);
  await writeMetadataFile({
    input,
    output,
    metadataFile,
    components: plan.components,
    dependencies: plan.dependencies,
    properties: plan.properties,
  });
  // A plain copy keeps the signature Bun wrote.
  await fsp.copyFile(plan.compiled!.executable, output);
  await fsp.chmod(output, 0o755);
}

// Bun compiles for the machine it runs on, so a stub for another platform
// would get an executable it cannot run.
async function assertStubForHost(stub: string): Promise<void> {
  const handle = await fsp.open(stub, "r").catch(() => undefined);
  if (!handle) {
    return; // Reported as a missing stub when the output is written.
  }
  const head = Buffer.alloc(4);
  try {
    await handle.read(head, 0, head.length, 0);
  } finally {
    await handle.close();
  }
  const magic = head.readUInt32BE(0);
  const platformOfStub =
    head[0] === 0x4d && head[1] === 0x5a
      ? "win32"
      : magic === 0x7f454c46
        ? "linux"
        : [0xcffaedfe, 0xfeedfacf, 0xcafebabe].includes(magic)
          ? "darwin"
          : undefined;
  if (platformOfStub && platformOfStub !== process.platform) {
    throw new Error(
      `--runtime bun cannot cross-compile: the stub ‘${stub}’ is for ${platformOfStub}, and Bun builds for ${process.platform}.`,
    );
  }
}

const compiledSource = /\.[cm]?[jt]sx?$/;

// The directory of the installed package a file under node_modules belongs to.
function packageDirectoryOf(file: string): string | undefined {
  const segments = file.split("/");
  const index = segments.lastIndexOf("node_modules");
  if (index === -1) {
    return undefined;
  }
  const length = segments[index + 1]?.startsWith("@") ? 3 : 2;
  return segments.length > index + length
    ? segments.slice(0, index + length).join("/")
    : undefined;
}

// The dependency modules Bun compiled, which must not be packed a second time.
// Everything else stays: data, native files and the application's own sources,
// which it may still read or spawn. A package in the payload with nothing
// compiled (one left external, say) loads from disk, and so do the packages it
// depends on, so their files stay even when Bun compiled them too.
async function filesNotToPackAgain(
  input: string,
  files: readonly string[],
  compiledInputs: readonly string[],
): Promise<Set<string>> {
  const compiled = new Set(
    compiledInputs.filter(
      (file) => compiledSource.test(file) && packageDirectoryOf(file),
    ),
  );
  const compiledPackages = new Set([...compiled].map(packageDirectoryOf));
  const installed = new Map<string, string>();
  for (const file of files) {
    const directory = packageDirectoryOf(file);
    if (directory !== undefined) {
      installed.set(directory, directory);
    }
  }

  const inputRealPath = await fsp.realpath(input);
  const fromDisk = new Set(
    [...installed.keys()].filter(
      (directory) => !compiledPackages.has(directory),
    ),
  );
  // A Set yields the members added while it is being walked.
  for (const directory of fromDisk) {
    const manifest = await readJsonFile(
      path.join(input, directory, "package.json"),
    ).catch(() => undefined);
    const names = Object.keys({
      ...manifest?.dependencies,
      ...manifest?.optionalDependencies,
      ...manifest?.peerDependencies,
    });
    for (const name of names) {
      const dependency = await resolveInstalledPackage(
        inputRealPath,
        directory,
        name,
        installed,
      );
      if (dependency !== undefined) {
        fromDisk.add(dependency);
      }
    }
  }

  return new Set(
    [...compiled].filter((file) => !fromDisk.has(packageDirectoryOf(file)!)),
  );
}

// What goes into one payload: the input files, and for Bun the executable
// compiled from the entry point.
interface PayloadPlan {
  commandFiles: Set<string>;
  files: string[];
  components: Component[];
  dependencies: DependencyGraphEntry[];
  // Added to the parent component of the metadata file.
  properties: Array<{ name: string; value: string }>;
  compiled?: CompiledBun;
}

async function planPayload({
  input,
  exclude,
  commands,
  runtime,
  bun,
  directName,
  targets,
}: {
  input: string;
  exclude: readonly string[];
  commands: string[][];
  runtime: Runtime;
  bun?: ResolvedRuntime["bun"] & { info: BunInfo };
  // Set for --direct: the output's file name.
  directName?: string;
  // Every output of the build, none of which is packed.
  targets: readonly { output: string; metadataFile?: string }[];
}): Promise<PayloadPlan> {
  const nodeName = path.basename(await fsp.realpath(process.execPath));
  const commandFiles = await resolveCommandFiles({
    input,
    commands,
    isProvided: (reference) => {
      if (runtime === "node") {
        return isBundledNodePath(reference, nodeName);
      }
      const normalized = path.posix.normalize(reference);
      return (
        runtime === "bun" &&
        [
          "app",
          `app/${bunExecutableName()}`,
          // Windows appends the `.exe`.
          ...(process.platform === "win32" ? ["app/main"] : []),
        ].includes(normalized)
      );
    },
  });

  const compiled = bun
    ? await compileWithBun({
        bun: bun.info,
        input,
        entry: bun.entry,
        mode: bun.mode,
        args: bun.args,
        name: directName ?? bunExecutableName(),
      })
    : undefined;
  try {
    const own = await ownOutputFiles(input, targets);
    let files = (await collectFiles(input, exclude, commandFiles)).filter(
      (file) =>
        commandFiles.has(file) ||
        !own.some((output) => file === output || file.startsWith(`${output}/`)),
    );
    await warnAboutCaxaBinaries(input, files, commandFiles);
    if (compiled && directName !== undefined) {
      const compiledFiles = new Set(compiled.inputs);
      const left = files.filter((file) => !compiledFiles.has(file));
      if (left.length > 0) {
        const shown = left.slice(0, 10).map((file) => `‘${file}’`);
        throw new Error(
          `--direct writes only the executable, so ${left.length} input files would be left out: ${shown.join(", ")}${left.length > shown.length ? ", …" : ""}. Exclude them with --exclude, or build without --direct.`,
        );
      }
      files = [];
    } else if (compiled) {
      const taken = files.find((file) =>
        ["app", `app/${bunExecutableName()}`].includes(file),
      );
      if (taken) {
        throw new Error(
          `‘${taken}’ in the input directory is where --runtime bun puts the executable; rename or exclude it.`,
        );
      }
      const omitted = await filesNotToPackAgain(input, files, compiled.inputs);
      const before = files.length;
      files = files.filter(
        (file) => !omitted.has(file) || commandFiles.has(file),
      );
      if (before > files.length) {
        console.log(
          `caxa: ${before - files.length} dependency modules are compiled into the executable and not packed again.`,
        );
      }
      await fsp.chmod(compiled.executable, 0o755);
      await setDeterministicFileTimes(compiled.executable);
    }
    const { components, dependencies } = await collectMetadata(
      input,
      files,
      runtime === "node"
        ? getRuntimeInformation()
        : bun
          ? bunRuntimeInformation(bun.info)
          : undefined,
      compiled?.inputs,
    );
    const properties = bun
      ? [
          { name: "cdx:caxa:runtime", value: "bun" },
          { name: "cdx:caxa:bunMode", value: bun.mode },
        ]
      : [];
    return {
      commandFiles,
      files,
      components,
      dependencies,
      properties,
      compiled,
    };
  } catch (error) {
    await removeCompiled(compiled);
    throw error;
  }
}

async function removeCompiled(compiled: CompiledBun | undefined) {
  if (compiled) {
    await removePath(compiled.scratch);
  }
}

const hostStub = () =>
  url.fileURLToPath(
    new URL(
      `../stubs/stub--${process.platform}--${process.arch}`,
      import.meta.url,
    ),
  );

export async function caxaBatch({
  input,
  targets,
  exclude = defaultExcludes,
  includeNode,
  runtime,
  bun,
  bunMode,
  entry,
  bunBuildArgs,
  direct,
  stub: requestedStub,
  compression: requestedCompression,
  payloadFormat,
  lazy = [],
  lazyAuto = false,
  upx = false,
  upxArgs = [],
  stripNode = true,
  force = true,
}: CommonBuildOptions & {
  targets: TargetOptions[];
  force?: boolean;
}): Promise<void> {
  if (!(await pathExists(input)) || !(await fsp.lstat(input)).isDirectory()) {
    throw new Error(`Input isn’t a directory: ‘${input}’.`);
  }
  if (targets.length === 0) {
    throw new Error("At least one target must be defined.");
  }

  const stub = requestedStub ?? hostStub();
  const compression = requestedCompression ?? "zstd";
  const shared = {
    includeNode,
    runtime,
    bunMode,
    entry,
    bunBuildArgs,
    direct,
  };
  const resolved = targets.map((target) => {
    if (target.output.endsWith(".app") || target.output.endsWith(".sh")) {
      throw new Error(
        "Batch builds currently support native stub outputs only (not .app or .sh).",
      );
    }
    const resolvedTarget = resolveRuntime(target, shared);
    if (resolvedTarget.direct) {
      const { identifier, uncompressionMessage } = target;
      assertNoPayloadOptions(target.output, {
        identifier,
        uncompressionMessage,
      });
    } else {
      assertCompressionSupported(target.output, compression);
      resolvePayloadFormat(payloadFormat, target.output);
    }
    return { target, ...resolvedTarget };
  });
  // In a mixed batch the shared payload options apply to the other targets.
  if (resolved.every((item) => item.direct)) {
    assertNoPayloadOptions(targets[0].output, {
      stub: requestedStub,
      compression: requestedCompression,
      payloadFormat,
      lazy,
      lazyAuto,
      upx,
      upxArgs,
    });
  }

  // Targets with the same runtime share one payload. Each Bun target compiles
  // its own entry, so it has a payload of its own.
  const groups = new Map<string | number, typeof resolved>();
  resolved.forEach((item, index) => {
    const key = item.runtime === "bun" ? index : item.runtime;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  });

  let bunInfo: BunInfo | undefined;
  if (resolved.some((item) => item.runtime === "bun")) {
    if (resolved.some((item) => item.runtime === "bun" && !item.direct)) {
      await assertStubForHost(stub);
    }
    bunInfo = await findBun(bun);
  } else if ([bun, bunMode, entry, bunBuildArgs].some((v) => v !== undefined)) {
    throw new Error("The Bun options need a target with --runtime bun.");
  }

  // Everything that can fail on the input is done before any output is written.
  const plans: Array<PayloadPlan & { lazyFiles: string[] }> = [];
  try {
    for (const group of groups.values()) {
      const [{ runtime, bun: bunBuild, target, direct }] = group;
      const plan = await planPayload({
        input,
        exclude,
        commands: group.map((item) => item.command),
        runtime,
        bun: bunBuild && { ...bunBuild, info: bunInfo! },
        directName: direct ? path.basename(target.output) : undefined,
        targets,
      });
      plans.push({ ...plan, lazyFiles: [] });
      plans[plans.length - 1].lazyFiles = await selectLazyMembers({
        input,
        files: plan.files,
        patterns: lazy,
        framed:
          !direct &&
          isFramedPayload(
            compression,
            resolvePayloadFormat(payloadFormat, target.output),
          ),
        output: target.output,
        auto: lazyAuto,
        commandFiles: plan.commandFiles,
      });
    }

    let index = 0;
    for (const group of groups.values()) {
      const {
        files,
        components,
        dependencies,
        properties,
        compiled,
        lazyFiles,
      } = plans[index];
      const plan = plans[index];
      index += 1;
      if (group[0].direct) {
        const [{ target }] = group;
        await writeDirectOutput({
          input,
          output: target.output,
          force: target.force ?? force,
          metadataFile: target.metadataFile ?? "binary-metadata.json",
          plan,
        });
        continue;
      }
      const includeNode = group[0].runtime === "node";
      const output = group[0].target.output;
      const batchPayloadFormat = resolvePayloadFormat(payloadFormat, output);
      const payloadPath = createPayloadTempPath(
        path.dirname(output),
        compression,
      );
      try {
        await ensureDir(path.dirname(payloadPath));
        const {
          size: payloadSize,
          index: payloadIndex,
          lazy: lazyMembers,
          aligned: alignedFrames,
          nodeStripped,
          nodeLibraries,
        } = await createPayloadArchive({
          input,
          files,
          destination: payloadPath,
          includeNode,
          compression,
          payloadFormat: batchPayloadFormat,
          upx,
          upxArgs,
          lazy: lazyFiles,
          stripNode,
          addedRoot: compiled?.root,
        });
        recordNodeBundle(components, {
          stripped: nodeStripped,
          libraries: nodeLibraries,
        });

        const contentAddressedIdentifier =
          await createContentAddressedIdentifier(payloadPath);

        for (const { target, command } of group) {
          await buildNativeOutput({
            output: target.output,
            force: target.force ?? force,
            metadataFile: target.metadataFile ?? "binary-metadata.json",
            identifier: target.identifier ?? contentAddressedIdentifier,
            command,
            uncompressionMessage: target.uncompressionMessage,
            compression,
            input,
            components,
            dependencies,
            stub,
            upx,
            upxArgs,
            payloadPath,
            payloadSize,
            payloadIndex,
            lazy: lazyMembers,
            aligned: alignedFrames,
            properties,
          });
        }
      } finally {
        await removePath(payloadPath);
      }
    }
  } finally {
    for (const plan of plans) {
      await removeCompiled(plan.compiled);
    }
  }
}

export default async function caxa({
  input,
  output,
  metadataFile = "binary-metadata.json",
  command: requestedCommand,
  force = true,
  exclude = defaultExcludes,
  includeNode: requestedIncludeNode,
  runtime,
  bun,
  bunMode,
  entry,
  bunBuildArgs,
  direct,
  stub: requestedStub,
  identifier,
  uncompressionMessage,
  compression: requestedCompression,
  payloadFormat,
  lazy = [],
  lazyAuto = false,
  upx = false,
  upxArgs = [],
  stripNode = true,
}: {
  input: string;
  output: string;
  metadataFile?: string;
  command?: string[];
  force?: boolean;
  exclude?: readonly string[];
  filter?: unknown;
  includeNode?: boolean;
  runtime?: Runtime;
  bun?: string;
  bunMode?: BunMode;
  entry?: string;
  bunBuildArgs?: readonly string[];
  direct?: boolean;
  stub?: string;
  identifier?: string;
  removeBuildDirectory?: boolean;
  uncompressionMessage?: string;
  compression?: PayloadCompression;
  payloadFormat?: PayloadFormat;
  lazy?: string[];
  lazyAuto?: boolean;
  upx?: boolean;
  upxArgs?: string[];
  stripNode?: boolean;
}): Promise<void> {
  if (!(await pathExists(input)) || !(await fsp.lstat(input)).isDirectory())
    throw new Error(`Input isn’t a directory: ‘${input}’.`);

  if (!exclude) exclude = defaultExcludes;
  const resolved = resolveRuntime({
    command: requestedCommand,
    runtime,
    includeNode: requestedIncludeNode,
    bunMode,
    entry,
    bunBuildArgs,
    direct,
  });
  const { command } = resolved;
  const stub = requestedStub ?? hostStub();
  const compression =
    requestedCompression ?? resolveCompressionForOutput(output);
  const includeNode = resolved.runtime === "node";
  if (resolved.runtime !== "bun" && bun !== undefined) {
    throw new Error("‘bun’ needs --runtime bun.");
  }
  if (resolved.direct) {
    assertNoPayloadOptions(output, {
      stub: requestedStub,
      compression: requestedCompression,
      payloadFormat,
      identifier,
      uncompressionMessage,
      lazy,
      lazyAuto,
      upx,
      upxArgs,
    });
  }
  assertCompressionSupported(output, compression);
  // Fails early when v2 is requested for .app or .sh outputs.
  const payloadFormatForOutput = resolvePayloadFormat(payloadFormat, output);
  let bunInfo: BunInfo | undefined;
  if (resolved.bun) {
    if (!resolved.direct && !/\.(app|sh)$/.test(output)) {
      await assertStubForHost(stub);
    }
    bunInfo = await findBun(bun);
  }

  const plan = await planPayload({
    input,
    exclude,
    commands: [command],
    runtime: resolved.runtime,
    bun: resolved.bun && { ...resolved.bun, info: bunInfo! },
    directName: resolved.direct ? path.basename(output) : undefined,
    targets: [{ output, metadataFile }],
  });
  const {
    commandFiles,
    files,
    components,
    dependencies,
    properties,
    compiled,
  } = plan;
  try {
    // .app and .sh outputs use v1, so --lazy fails here for them too.
    const lazyFiles = await selectLazyMembers({
      input,
      files,
      patterns: lazy,
      framed:
        !resolved.direct &&
        !output.endsWith(".app") &&
        !output.endsWith(".sh") &&
        isFramedPayload(compression, payloadFormatForOutput),
      output,
      auto: lazyAuto,
      commandFiles,
    });

    if (resolved.direct) {
      await writeDirectOutput({ input, output, force, metadataFile, plan });
    } else if (output.endsWith(".app")) {
      await validateOutput(output, force);

      if (process.platform !== "darwin")
        throw new Error(
          "macOS Application Bundles (.app) are supported in macOS only.",
        );

      await ensureDir(path.join(output, "Contents", "MacOS"));
      await ensureDir(path.join(output, "Contents", "Resources"));

      const name = path.basename(output, ".app");

      await fsp.writeFile(
        path.join(output, "Contents", "MacOS", name),
        stripIndent`
        #!/usr/bin/env sh
        open "$(dirname "$0")/../Resources/${name}"
      ` + "\n",
        { mode: 0o755 },
      );

      await fsp.writeFile(
        path.join(output, "Contents", "Resources", name),
        stripIndent`
        #!/usr/bin/env sh
        export CAXA_APP_DIR="$(CDPATH= cd -- "$(dirname "$0")/application" && pwd -P)"
        export CAXA_ARGV0="$0"
        ${command
          .map(
            (p) =>
              `"${p.replace(/\{\{\s*caxa\s*}}/g, `$(dirname "$0")/application`)}"`,
          )
          .join(" ")}
      ` + "\n",
        { mode: 0o755 },
      );

      const appDest = path.join(output, "Contents", "Resources", "application");
      await ensureDir(appDest);

      for (const file of files) {
        const src = path.join(input, file);
        const dest = path.join(appDest, file);
        await copyEntry(src, dest);
      }
      if (compiled) {
        await copyDirectoryContents(compiled.root, appDest);
      }

      if (includeNode) {
        const bundle = await preparePortableNodeBundle({
          stagingParent: path.dirname(output),
          upx,
          upxArgs,
          strip: stripNode,
        });
        try {
          await copyDirectoryContents(bundle.root, appDest);
        } finally {
          await removePath(bundle.root);
        }
        recordNodeBundle(components, bundle);
      }
      // Written last: it records whether the bundled Node was stripped.
      await writeMetadataFile({
        input,
        output,
        metadataFile,
        components,
        dependencies,
        properties,
      });
    } else if (output.endsWith(".sh")) {
      await validateOutput(output, force);

      if (process.platform === "win32")
        throw new Error("The Shell Stub (.sh) isn’t supported in Windows.");

      const payloadPath = createPayloadTempPath(
        path.dirname(output),
        compression,
      );
      try {
        const { nodeStripped, nodeLibraries } = await createPayloadArchive({
          input,
          files,
          destination: payloadPath,
          includeNode,
          compression,
          payloadFormat: payloadFormatForOutput,
          upx,
          upxArgs,
          stripNode,
          addedRoot: compiled?.root,
        });
        recordNodeBundle(components, {
          stripped: nodeStripped,
          libraries: nodeLibraries,
        });
        await writeMetadataFile({
          input,
          output,
          metadataFile,
          components,
          dependencies,
          properties,
        });
        if (!identifier) {
          identifier = await createContentAddressedIdentifier(payloadPath);
        }

        let shellStub =
          stripIndent`
        #!/usr/bin/env sh
        caxa_temp_dir="\${TMPDIR:-$(dirname $(mktemp))}"
        export CAXA_TMP="\${caxa_temp_dir%/}/caxa"
        export CAXA_ID="${identifier}"
        # The temp directory can be shared, so a root is used only if it is a
        # directory of this user, or one of root that already holds the app,
        # and only its owner can write to it. The native stub has the same rules.
        caxa_uid="$(id -u)"
        caxa_use_root() {
          [ -e "$1" ] || [ -L "$1" ] || mkdir -m 755 "$1" 2>/dev/null
          LC_ALL=C ls -ldn "$1" 2>/dev/null | (
            read -r mode links owner rest
            case "$mode" in d????-??-*) ;; *) exit 1 ;; esac
            [ "$owner" = "$caxa_uid" ] && exit 0
            [ "$owner" = 0 ] && [ -d "$1/apps/$CAXA_ID" ] && [ ! -d "$1/locks/$CAXA_ID" ]
          )
        }
        if ! caxa_use_root "$CAXA_TMP"; then
          CAXA_TMP="$CAXA_TMP-$caxa_uid"
          if ! caxa_use_root "$CAXA_TMP"; then
            echo "caxa: cannot use $CAXA_TMP: it is not a directory that only you can write to; set TMPDIR to one that is" >&2
            exit 1
          fi
        fi
        while true
        do
          export CAXA_LOCK="$CAXA_TMP/locks/$CAXA_ID"
          export CAXA_APP="$CAXA_TMP/apps/$CAXA_ID"
          if [ -d "$CAXA_APP" ] && [ ! -d "$CAXA_LOCK" ]; then
             break
          fi
          
          ${uncompressionMessage ? `echo "${uncompressionMessage}" >&2` : ""}
          (
            umask go-w
            mkdir -p "$CAXA_LOCK" "$CAXA_APP"
            tail -n+{{lines}} "$0" | tar -xz -C "$CAXA_APP"
          )
          rmdir "$CAXA_LOCK"
          break
        done
        export CAXA_APP_DIR="$(CDPATH= cd -- "$CAXA_APP" && pwd -P)"
        export CAXA_ARGV0="$0"
        exec ${command
          .map((p) => `"${p.replace(/\{\{\s*caxa\s*}}/g, `"$CAXA_APP"`)}"`)
          .join(" ")} "$@"
      ` + "\n";

        shellStub = shellStub.replace(
          "{{lines}}",
          String(shellStub.split("\n").length),
        );
        await fsp.writeFile(output, shellStub, { mode: 0o755 });
        await appendFile(payloadPath, output);
      } finally {
        await removePath(payloadPath);
      }
    } else {
      const payloadPath = createPayloadTempPath(
        path.dirname(output),
        compression,
      );
      try {
        const {
          size: payloadSize,
          index: payloadIndex,
          lazy: lazyMembers,
          aligned: alignedFrames,
          nodeStripped,
          nodeLibraries,
        } = await createPayloadArchive({
          input,
          files,
          destination: payloadPath,
          includeNode,
          compression,
          payloadFormat: payloadFormatForOutput,
          upx,
          upxArgs,
          lazy: lazyFiles,
          stripNode,
          addedRoot: compiled?.root,
        });
        recordNodeBundle(components, {
          stripped: nodeStripped,
          libraries: nodeLibraries,
        });
        if (!identifier) {
          identifier = await createContentAddressedIdentifier(payloadPath);
        }
        await buildNativeOutput({
          output,
          force,
          metadataFile,
          identifier,
          command,
          uncompressionMessage,
          compression,
          input,
          components,
          dependencies,
          stub,
          upx,
          upxArgs,
          payloadPath,
          payloadSize,
          payloadIndex,
          lazy: lazyMembers,
          aligned: alignedFrames,
          properties,
        });
      } finally {
        await removePath(payloadPath);
      }
    }
  } finally {
    await removeCompiled(compiled);
  }
}

if (
  url.fileURLToPath(import.meta.url) === (await fsp.realpath(process.argv[1]))
) {
  const version = JSON.parse(
    await fsp.readFile(new URL("../package.json", import.meta.url), "utf8"),
  ).version;
  const helpText = createCliHelpText(version);

  try {
    const parsedArguments = parseCliArguments(process.argv.slice(2));

    if (parsedArguments.showHelp) {
      console.log(helpText);
      process.exit(0);
    }

    if (parsedArguments.showVersion) {
      console.log(version);
      process.exit(0);
    }

    if (!parsedArguments.options.input) {
      throw new Error("Missing required option ‘--input’.\n");
    }

    if (parsedArguments.options.targetsFile) {
      if (
        parsedArguments.options.output ||
        parsedArguments.command.length > 0
      ) {
        throw new Error(
          "Use either --targets-file or --output with a command, not both.",
        );
      }

      const targets = await readJsonFile(parsedArguments.options.targetsFile);
      if (!Array.isArray(targets)) {
        throw new Error("Targets file must contain a JSON array.");
      }

      await caxaBatch({
        input: parsedArguments.options.input,
        exclude: parsedArguments.options.exclude,
        includeNode: parsedArguments.options.includeNode,
        runtime: parsedArguments.options.runtime,
        bun: parsedArguments.options.bun,
        bunMode: parsedArguments.options.bunMode,
        entry: parsedArguments.options.entry,
        bunBuildArgs: parsedArguments.options.bunBuildArgs,
        direct: parsedArguments.options.direct,
        stub: parsedArguments.options.stub,
        compression: parsedArguments.options.compression,
        payloadFormat: parsedArguments.options.payloadFormat,
        lazy: parsedArguments.options.lazy,
        lazyAuto: parsedArguments.options.lazyAuto,
        upx: parsedArguments.options.upx,
        upxArgs: parsedArguments.options.upxArgs,
        stripNode: parsedArguments.options.stripNode,
        force: parsedArguments.options.force,
        targets,
      });
      process.exit(0);
    }

    if (!parsedArguments.options.output) {
      throw new Error("Missing required option ‘--output’.\n");
    }
    await caxa({
      ...parsedArguments.options,
      input: parsedArguments.options.input,
      output: parsedArguments.options.output,
      command: parsedArguments.command,
    });
  } catch (error: any) {
    console.error(error.message);
    console.error();
    console.error(helpText);
    process.exit(1);
  }
}
