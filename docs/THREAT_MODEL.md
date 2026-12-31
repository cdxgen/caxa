# Threat Model

This document describes the threat model for caxa — a Node.js application packager that creates self-extracting executables using a TypeScript builder and a native Rust bootstrap stub. It identifies threat actors, trust boundaries, attack surfaces, and mitigations across caxa's main components: CLI, library API, archive creation pipeline, portable Node bundling, runtime extraction stub, and release artifacts.

## System Overview

caxa packages a Node.js application into a self-extracting executable by:

1. Collecting files from an input directory
2. Applying default and user-provided exclude rules
3. Bundling a portable Node runtime, or compiling the entry point into an executable with Bun (`--runtime bun`)
4. Creating a compressed tar payload (`gzip`, one `zstd` stream, or independent `zstd` frames with an index)
5. Appending the payload, frame index and footer metadata to a native Rust stub
6. Extracting the payload to a local cache directory and launching the packaged command; lazy members are extracted on their first run, or by a background prefetcher

caxa operates in four primary modes:

1. **CLI** (`build/index.mjs`) — Command-line packaging of a project
2. **Library** (`source/index.mts`) — Programmatic use from JavaScript/TypeScript
3. **Native Runtime Stub** (`stubs/src/main.rs`) — Self-extracting executable bootstrapper
4. **Shell Stub** (`.sh` mode) — POSIX shell-based self-extracting script

## Trust Boundaries

```text
┌──────────────────────────────────────────────────────────────────────┐
│                         User Environment                             │
│  ┌───────────┐   ┌──────────────┐   ┌────────────────────────────┐   │
│  │ CLI / API │   │ Build Inputs │   │ Packaged Binary Execution  │   │
│  └─────┬─────┘   └──────┬───────┘   └──────────────┬─────────────┘   │
│        │                │                          │                 │
│  ══════╪════════════════╪══════════════════════════╪══════           │
│  Trust boundary 1: caxa code ←→ input project tree / metadata        │
│        │                                          │                  │
│  ┌─────▼──────────────────────────────┐  ┌────────▼───────────────┐  │
│  │ TypeScript builder + archive flow  │  │ Native / shell stub    │  │
│  └─────┬──────────────────────────────┘  └────────┬───────────────┘  │
│        │                                          │                  │
│  ══════╪══════════════════════════════════════════╪══════            │
│  Trust boundary 2: packaged payload ←→ host filesystem/cache         │
│        │                                          │                  │
│  ┌─────▼──────────────────────────────────────────▼──────────────┐   │
│  │          Extracted application tree and bundled runtime       │   │
│  └───────────────────────────────────────────────────────────────┘   │
└──────────────────────────────────────────────────────────────────────┘

Trust boundary 3: caxa release process ←→ published npm package / artifacts
Trust boundary 4: caxa process ←→ external tools (`bun`, `cargo`, `zig`, `upx`, `strip`, `codesign`) and platform loaders
```

## Threat Actors

| Actor                             | Capability                                                                     | Motivation                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| **Malicious project author**      | Controls the input directory being packaged                                    | Ship a binary that leaks secrets, breaks extraction safety, or poisons caches |
| **Environment manipulator**       | Controls env vars or temp/cache locations during build or runtime              | Influence tool behavior, redirect cache use, or alter runtime lookup          |
| **Compromised dependency/tool**   | Compromises `archiver`, Node.js, Rust crates, UPX, or platform loader behavior | Execute unintended code during packaging or extraction                        |
| **Compromised release pipeline**  | Modifies published npm artifacts or prebuilt stubs                             | Distribute tampered packages or binaries                                      |
| **Local attacker on shared host** | Can inspect or race temp/cache directories                                     | Read extracted content or interfere with cache reuse                          |

## Threats and Mitigations by Component

### 1. CLI and Library (`build/index.mjs`, programmatic API)

#### T1.1 — Command injection during build

**Threat:** User-controlled paths or options escape command boundaries when caxa invokes external tools such as `upx` or `cargo`.

**Mitigations:**

- caxa uses array-based `spawn` invocation instead of shell-evaluated command strings, for `upx`, `strip` and `codesign` alike
- UPX arguments are split explicitly before execution, and `--upx-args` stops collecting values at the next caxa option
- Rust stub builds (`cargo build --locked`) are controlled by a Node-managed script rather than shell glue

**Residual risk:** Low.

#### T1.2 — Dangerous file inclusion from the input tree

**Threat:** caxa unintentionally includes secrets, metadata, or bulky non-runtime files from the project tree, increasing size or exposing sensitive material.

**Mitigations:**

- `defaultExcludes` remove common VCS, CI, docs, tests, sourcemaps, declarations, and package metadata
- users can provide stricter excludes for their own project layout
- a file that the command names through `{{caxa}}/...` is packaged even when an exclude matches it, and the build output says so

**Residual risk:** Medium — application-specific secrets can still be included if users do not exclude them.

#### T1.3 — Build self-contamination

**Threat:** Generated sidecar artifacts from one build become input to a subsequent build and change payload contents unexpectedly.

**Mitigations:**

- `binary-metadata.json` is excluded by default
- temp payloads are created outside the packaged tree and removed after use

**Residual risk:** Low.

#### T1.4 — The directory a Bun build runs in

**Threat:** `bun build` reads `bunfig.toml` and `.env` from its working directory, which may belong to a project nobody has vetted. A `bunfig.toml` there can replace the entry point or define constants, and `.env` values reach build-time macros. A `bun` planted in that directory could also be picked up.

**Mitigations:**

- every Bun process gets an empty `--config` file and `--no-env-file`, and `BUN_OPTIONS` and `BUN_BE_BUN` are removed from its environment
- Bun is run without a shell from `--bun` or an absolute `PATH` entry, and is never downloaded
- `--bun-build-arg` accepts a fixed list of flags, with values only in the joined form, so a config, preload, env-file, autoload or target flag cannot be passed
- executables are built with `bunfig.toml`, `.env`, `tsconfig.json` and `package.json` autoloading off

**Residual risk:** Medium — the input is still code to be packaged: in `bytecode` mode its macros run during the build, and its `tsconfig.json` and `package.json` shape module resolution. Running caxa itself through `bunx` inside such a directory is outside these controls.

#### T1.5 — Environment of a Bun executable

**Threat:** An attacker who controls the environment of a finished binary changes what it runs.

**Mitigations:**

- AOT executables refuse the `--preload` that `BUN_OPTIONS` would add, since it names code that was not compiled into them

**Residual risk:** Medium — Bun honours `BUN_BE_BUN` in both modes and `BUN_OPTIONS` in bytecode mode, as Node.js honours `NODE_OPTIONS`. caxa does not filter the environment of the application.

#### T1.6 — Code in the directory a Bun executable is started in

**Threat:** An executable that imports a package that was not compiled into it looks for it in the `node_modules` of the current directory and runs it. A project that such a program scans can plant the package. This happens in `bytecode` executables for names computed at run time and for files of external packages, and in AOT executables as soon as one package is left external or `--aot-allow-code-from-disk` is passed.

**Mitigations:**

- AOT executables with nothing left external refuse code that was not compiled into them
- the README tells authors of programs that run in untrusted directories to use `--bun-mode aot` and leave nothing external

**Residual risk:** High for programs with such imports that are started in untrusted directories; Low for AOT executables with nothing left external.

### 2. Archive Creation and Portable Node Bundling

#### T2.1 — Portable runtime library confusion

**Threat:** The packaged binary resolves shared libraries from unintended host locations instead of the bundled runtime.

**Mitigations:**

- caxa discovers non-system runtime dependencies explicitly for macOS and Linux
- wrapper scripts set `DYLD_LIBRARY_PATH` or `LD_LIBRARY_PATH` to the packaged runtime directory
- Windows packaging copies neighboring runtime `.dll` files next to the bundled executable

**Residual risk:** Medium — platform loader behavior varies across distributions and vendor builds.

#### T2.2 — Non-deterministic cache identity

**Threat:** Identical application payloads produce different cache identifiers, causing unnecessary re-extraction and making cache integrity harder to reason about.

**Mitigations:**

- content-addressed identifiers can be derived from the payload hash
- portable runtime staging normalizes file mtimes to stabilize payload fingerprints
- stripping the bundled runtime (`strip`, and an ad-hoc `codesign` on macOS) is deterministic, and split frames are cut from the frame bytes and the part size alone
- users can still override with `--identifier` when isolation is preferred over reuse

**Residual risk:** Low to Medium.

#### T2.3 — Bundled runtime no longer matches its upstream release

**Threat:** The stripped Node executable no longer matches the checksum of the Node release it was copied from, and on macOS no longer carries the Node.js Foundation's Developer ID signature. A consumer who verifies the bundled runtime against upstream, or trusts it because of that signature, can be misled or can reject a legitimate binary.

**Mitigations:**

- only symbols are removed: `strip --strip-all` keeps the dynamic symbol table on Linux, and `strip -x` keeps every global symbol on macOS
- on macOS the copy is signed ad hoc with the original's identifier, entitlements and hardened-runtime flag, then checked with `codesign --verify --strict`; any failure bundles the unstripped original with a warning
- `binary-metadata.json` marks a stripped runtime with `cdx:caxa:stripped` on the Node component
- `--no-strip-node` bundles the runtime byte for byte for those who verify it against upstream

**Residual risk:** Low.

### 3. Native Runtime Stub (`stubs/src/main.rs`)

#### T3.1 — Path traversal during extraction

**Threat:** A crafted tar entry escapes the intended extraction root and overwrites host files.

**Mitigations:**

- extraction targets are validated against the cleaned destination prefix
- unsafe paths cause extraction failure
- tests cover zip-slip style traversal attempts

**Residual risk:** Low.

#### T3.2 — Malformed footer or trailer parsing

**Threat:** A modified binary causes the stub to misinterpret payload boundaries or execute with attacker-controlled metadata.

**Mitigations:**

- trailer offsets and footer size relationships are validated
- invalid footer JSON or overlapping payload/footer regions abort execution
- a v2 frame index must be contiguous and cover the payload exactly, with checked arithmetic and hard caps on the frame count (65,536), frame size (512 MiB), total size (64 GiB) and footer size (1 MiB); every frame must decode to exactly its declared size, so decompression bombs and truncated frames are errors
- `lazy` and `aligned` footer entries must name distinct, existing frames and sizes that fit them
- all of this is checked before anything is extracted
- a split frame's `parts` must be non-empty and sum exactly to its index entry, with a bounded count; each part decodes into its own disjoint range, bounded by its declared size, and a lazy member's sha256 is computed over the very part buffers that were decoded
- legacy fallback parsing still validates separators and JSON structure

**Residual risk:** Low.

#### T3.3 — Cache corruption or unsafe reuse

**Threat:** Concurrent processes race extraction or reuse a partially extracted cache directory.

**Mitigations:**

- extraction uses lock directories before a cache is considered usable
- failed extraction removes partial directories and locks
- content-addressed identifiers permit reuse only when payload contents match

**Residual risk:** Medium — a local attacker with write access to the cache directory can still interfere unless the host is isolated. T3.8 describes how the default directory is kept from other users.

#### T3.4 — Lazy member placeholders

**Threat:** A placeholder decodes its member from whatever binary it finds, so an attacker who controls the environment (`CAXA_EXECUTABLE`) or moves binaries around could make it install and run other code. Separately, tools that read, hash or scan the extracted tree before a member's first run see the placeholder's bytes, not the member's.

**Mitigations:**

- the source binary must carry the placeholder's identifier and the same frame index entry, and the frame must match the sha256 recorded in the placeholder, which is hashed from the very bytes that are decoded
- the frame must hold exactly one regular entry with the member's path, size and data offset
- the member is written to a temp file and renamed over the placeholder only after every check passes; concurrent first runs each write their own temp file
- on macOS, where a placeholder can start just as a concurrent first run replaces it, the stub runs the file only if it sits at `apps/<identifier>/<attempt>/<member>` of the binary in `CAXA_EXECUTABLE`
- lazy members are opt-in, and only native executables and `#!` scripts qualify; the build lists every selected file
- `binary-metadata.json` records every lazy member as `cdx:caxa:lazyMember` on the package that contains it, so an SBOM built from it tells consumers which files may be placeholders

**Residual risk:** Medium — the placeholder, and the sha256 it records, live in the cache directory, so a local attacker with write access to it has the same power as in T3.3. Software that inspects the extracted tree should run after the prefetcher's `.caxa-prefetched` marker appears, or use `CAXA_PREFETCH` and the lazy members recorded in the build output and `binary-metadata.json` to know which files are placeholders.

#### T3.5 — Background prefetcher

**Threat:** A detached copy of the stub keeps working after the app has started, so it could be steered by its environment to act on another directory, outlive or interfere with the app, or hold resources the caller is waiting on.

**Mitigations:**

- it acts only on `<temp>/apps/<its own identifier>/<attempt>` (no `..`, no symlinked directory); anything else makes it exit 0 without running the app, and the app never sees `CAXA_PREFETCH_APP`
- it only replaces placeholders of its own identifier, through the same verified temp-file-and-rename path as a first run, and never touches a real file
- one prefetcher per app directory (a pid lock, replaced only when its writer is gone or it is stale); leftover temp files are removed only when their writer's pid is gone and its lock is free
- it runs at `nice 10` in its own process group, with stdio on `/dev/null` and every other inherited descriptor closed, and its heap stays around a megabyte
- `CAXA_PREFETCH=0` disables it

**Residual risk:** Low.

#### T3.6 — In-place decode into mapped files

**Threat:** Decoding straight into a memory-mapped file can crash on a full disk (`SIGBUS`), leave a partly written file behind, or produce a file that the platform refuses to run.

**Mitigations:**

- the temp file is preallocated before it is mapped, so a full disk fails with an error instead of a signal
- the file is renamed into place only after the decoded size and the tar entry (and, for lazy members, the sha256) check out; any failure removes it
- on macOS, which kills a signed binary whose pages were written through a writable mapping, the verified bytes are written once more with `write()` into a fresh file
- frames without the aligned layout, and filesystems that cannot preallocate or map, use the buffered path

**Residual risk:** Low.

#### T3.7 — Inherited application directory

**Threat:** An application resolves helper programs through `CAXA_APP_DIR`, and an attacker who controls the environment points it elsewhere.

**Mitigations:**

- the native stub and the `.sh` and `.app` launchers always overwrite an inherited value with the directory they run the app from

**Residual risk:** Low — a process the app starts can change the value for its own children, as with any environment variable.

#### T3.8: Planted cache in a shared temp directory

**Threat:** Another local user creates the default extraction directory (`/tmp/caxa` on Linux) first and puts a program at `apps/<identifier>/<attempt>`. The identifier of a released binary is public, and an existing application directory without a lock is run as it is.

**Mitigations:**

- on Linux and macOS the native stub and the `.sh` launcher use a default directory only when `lstat` shows a real directory, owned by the effective user or root and not writable by group or others; otherwise they use `caxa-<euid>` under the same rules, or stop
- the directory is created first and then judged by what is there, so losing a race to create it gives the attacker nothing
- it is created with mode 0755, and the stub extracts with group and other write permission masked, so a permissive umask does not open the directories below it
- an untrusted directory is avoided and never repaired, because entries made while others could write there cannot be told apart
- the prefetcher accepts only application directories below a root that passes the same check

**Residual risk:** Low. The temp directory itself must be sticky, as `/tmp` is, or writable by the user alone; otherwise others can rename what is in it. Another user can still occupy both names, which stops the application with an error. Files the application writes into its own directory, such as the V8 compile cache, follow the application's umask. `CAXA_TEMP_DIR` is not checked, and on Windows the temp directory belongs to the user.

### 4. Shell Stub Mode

#### T4.1 — Shell execution environment influence

**Threat:** Host shell behavior, inherited environment variables, or temp directory behavior alters extraction or launch flow.

**Mitigations:**

- shell mode is explicitly limited and documented
- shell stubs remain gzip-only, reducing format complexity in this path
- the default extraction directory is checked as described in T3.8, and users can set `TMPDIR` for controlled environments

**Residual risk:** Medium — shell execution inherits more host behavior than the native Rust stub path.

### 5. CI/CD and Release Artifacts

#### T5.1 — Tampered stub binaries or published package

**Threat:** Prebuilt stubs or published npm artifacts are modified during release.

**Mitigations:**

- Rust stubs are built from committed source and a committed `Cargo.lock` in the repository
- tests rebuild stubs locally before verification
- caxa now has a minimal runtime dependency surface, reducing supply-chain exposure

**Residual risk:** Medium — provenance and artifact signing remain important release controls.

## Security Controls Summary

| Control Area            | Current Controls                                                                  |
| ----------------------- | --------------------------------------------------------------------------------- |
| Extraction safety       | Tar path validation, symlink-aware copy logic, lock directories                   |
| Payload validation      | Trailer, frame index, footer and part checks with hard caps, before extraction    |
| Lazy member integrity   | Identifier, index entry and sha256 checks; verified temp file, then rename        |
| Background work         | Prefetcher confined to its own app directory and identifier, best effort, opt-out |
| Build process safety    | Array-based subprocess invocation, minimized shell usage                          |
| Runtime portability     | Explicit runtime dependency discovery and packaged library wrappers               |
| Cache reuse integrity   | Payload-derived identifiers for identical builds                                  |
| Cache ownership         | Default directory must belong to the user or root, writable by its owner alone    |
| Artifact hygiene        | Conservative default excludes for docs, tests, sourcemaps, declarations, metadata |
| Dependency minimization | Two runtime npm dependencies (`archiver`, `@cdxgen/cdx-purl`)                     |

## Residual Risks and Design Tradeoffs

- caxa intentionally extracts application files to disk; it is not a source-hiding product
- caxa packages existing applications and runtimes; it does not sandbox the packaged app itself
- portable runtime support depends on platform-specific loader behavior and upstream Node distribution layouts
- shell stub mode is inherently less controlled than the native Rust stub path
- default excludes are conservative but cannot know every application's runtime needs

## Operational Guidance

- Package untrusted projects only in isolated environments
- Unset `BUN_BE_BUN` and `BUN_OPTIONS` where a Bun-built binary runs in an environment you do not trust
- Use explicit `--identifier` values when shared cache reuse is not desired
- Review and tighten excludes for projects with secrets or large non-runtime assets
- Prefer native stub outputs over shell stub outputs where possible
- Validate packaged binaries in CI with startup and cache reuse smoke tests

## Related Documents

- [../SECURITY.md](../SECURITY.md) — Security reporting policy and supported versions
- [../README.md](../README.md) — Packaging model, compression choices, and runtime behavior
