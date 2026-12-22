// Compiling an entry point with Bun for `--runtime bun`.
//
// Bun is never downloaded: caxa runs the one named by `--bun` or found on PATH.
// The build may run in a directory nobody has vetted, so every Bun process
// gets an empty config file and no .env loading, and no shell is involved.

import { spawn } from "node:child_process";
import * as fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";

export type BunMode = "aot" | "bytecode";

const minimumBunVersion = "1.5.0";

export interface BunInfo {
  // Absolute path of the Bun executable.
  path: string;
  version: string;
  // Its `process.versions`, which lists the libraries built into it.
  versions: Record<string, string>;
}

export interface CompiledBun {
  // Holds everything below; remove it when the build is done.
  scratch: string;
  // Directory whose content joins the payload, holding only the executable.
  root: string;
  executable: string;
  // The files Bun compiled, relative to the input's real path with forward
  // slashes. Paths outside the input start with "../".
  inputs: string[];
}

// Bun flags that may be passed through, spelled `--name` or `--name=value`.
// Everything else is rejected: Bun silently ignores flags it does not know,
// and several of the known ones would undo what caxa guarantees.
const passThroughSwitches = new Set([
  "--aot-allow-code-from-disk",
  "--aot-huge-heap",
  "--development",
  "--emit-dce-annotations",
  "--ignore-dce-annotations",
  "--jsx-side-effects",
  "--keep-names",
  "--minify",
  "--minify-identifiers",
  "--minify-restructure",
  "--minify-syntax",
  "--minify-whitespace",
  "--no-compile-function-source",
  "--no-macros",
  "--no-optimize-bytecode",
  "--preserve-symlinks",
  "--preserve-symlinks-main",
  "--production",
  "--react-compiler",
  "--reject-unresolved",
  "--trim",
  "--windows-hide-console",
]);

const passThroughValueFlags = new Set([
  "--allow-unresolved",
  "--aot-harden",
  "--aot-order",
  "--asset",
  "--asset-naming",
  "--banner",
  "--bytecode-depth",
  "--bytecode-order",
  "--chunk-naming",
  "--compile-jit-policy",
  "--conditions",
  "--define",
  "--disallow-code-generation-from-strings",
  "--drop",
  "--drop-labels",
  "--entry-naming",
  "--extension-order",
  "--external",
  "--feature",
  "--footer",
  "--jsx-factory",
  "--jsx-fragment",
  "--jsx-import-source",
  "--jsx-runtime",
  "--legal-comments",
  "--loader",
  "--main-fields",
  "--packages",
  "--public-path",
  "--root",
  "--sourcemap",
  "--trim-locales",
  "--tsconfig-override",
  "--tsconfig-raw",
  "--windows-copyright",
  "--windows-description",
  "--windows-icon",
  "--windows-publisher",
  "--windows-title",
  "--windows-version",
]);

// Why a flag is refused, for the ones someone is likely to try.
function refusalReason(name: string): string {
  if (
    /autoload|env-file|config|preload|^-[cr]$|require|import$|exec-argv/.test(
      name,
    )
  ) {
    return "it could make the build or the executable load bunfig.toml, .env or other code from the directory it runs in";
  }
  if (/target|executable-path/.test(name)) {
    return "caxa builds for the platform it runs on: AOT cannot cross-compile, and Bun would download a runtime for another target";
  }
  return "caxa sets it itself or does not support it";
}

export function validateBunBuildArgs(args: readonly string[]): void {
  for (const arg of args) {
    const equals = arg.indexOf("=");
    const name = equals === -1 ? arg : arg.slice(0, equals);
    if (passThroughSwitches.has(name)) {
      if (equals !== -1) {
        throw new Error(`--bun-build-arg ‘${name}’ takes no value.`);
      }
      continue;
    }
    if (passThroughValueFlags.has(name)) {
      // A separate value would let Bun take caxa's next argument instead.
      if (equals === -1 || equals === arg.length - 1) {
        throw new Error(
          `--bun-build-arg ‘${name}’ needs its value in the same argument, as ‘${name}=value’.`,
        );
      }
      continue;
    }
    if (!name.startsWith("-")) {
      throw new Error(
        `--bun-build-arg ‘${arg}’ is not a flag. Write values as ‘--flag=value’.`,
      );
    }
    throw new Error(
      `--bun-build-arg ‘${name}’ is not allowed: ${refusalReason(name)}.`,
    );
  }
}

// The environment for Bun processes. BUN_OPTIONS adds flags to any Bun command,
// which would get around validateBunBuildArgs, and BUN_BE_BUN is for compiled
// executables.
function bunEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (["BUN_OPTIONS", "BUN_BE_BUN"].includes(key.toUpperCase())) {
      delete env[key];
    }
  }
  return env;
}

// Finds `bun` without a shell. Only absolute PATH entries are searched, and the
// result is absolute, so a `bun` planted in the current or the input directory
// is never run by accident (Windows would otherwise look there first).
async function resolveBunPath(bun: string | undefined): Promise<string> {
  if (bun !== undefined) {
    return path.resolve(bun);
  }
  const name = process.platform === "win32" ? "bun.exe" : "bun";
  const pathKey = Object.keys(process.env).find(
    (key) => key.toUpperCase() === "PATH",
  );
  for (const directory of (process.env[pathKey ?? "PATH"] ?? "").split(
    path.delimiter,
  )) {
    if (!path.isAbsolute(directory)) {
      continue;
    }
    const candidate = path.join(directory, name);
    const stats = await fsp.stat(candidate).catch(() => undefined);
    if (stats?.isFile()) {
      return candidate;
    }
  }
  throw new Error(
    `Bun was not found on PATH. Install Bun ${minimumBunVersion} or later, or pass --bun <path>; caxa does not download it.`,
  );
}

function run(
  command: string,
  args: string[],
  { cwd, capture }: { cwd: string; capture: boolean },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: bunEnvironment(),
      stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
    });
    let stdout = "";
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.on("error", (error) => {
      reject(new Error(`Cannot run Bun at ‘${command}’: ${error.message}`));
    });
    child.on("close", (code) => {
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(`Bun at ‘${command}’ exited with code ${code}.`));
      }
    });
  });
}

function isOlderThan(version: string, minimum: string): boolean {
  const parts = (value: string) =>
    value.split(/[-+]/)[0].split(".").map(Number);
  const [have, need] = [parts(version), parts(minimum)];
  for (let index = 0; index < need.length; index += 1) {
    if (have[index] !== need[index]) {
      return !(have[index] > need[index]);
    }
  }
  return false;
}

// Flags that keep a Bun process from reading bunfig.toml and .env. An empty
// config file replaces the one in the working directory, which `bun build`
// otherwise loads even when the executable is told not to autoload it.
async function isolationFlags(scratch: string): Promise<string[]> {
  const config = path.join(scratch, "bunfig.toml");
  await fsp.writeFile(config, "");
  return [`--config=${config}`, "--no-env-file"];
}

async function createScratchDirectory(): Promise<string> {
  return fsp.realpath(
    await fsp.mkdtemp(path.join(os.tmpdir(), "caxa-bun-build-")),
  );
}

export async function findBun(bun?: string): Promise<BunInfo> {
  const bunPath = await resolveBunPath(bun);
  const scratch = await createScratchDirectory();
  try {
    const options = { cwd: scratch, capture: true };
    const version = (await run(bunPath, ["--version"], options)).trim();
    if (isOlderThan(version, minimumBunVersion)) {
      throw new Error(
        `--runtime bun needs Bun ${minimumBunVersion} or later, but ‘${bunPath}’ is ${version}.`,
      );
    }
    const versions = await run(
      bunPath,
      [
        ...(await isolationFlags(scratch)),
        "-e",
        "console.log(JSON.stringify(process.versions))",
      ],
      options,
    );
    return { path: bunPath, version, versions: JSON.parse(versions) };
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true });
  }
}

// Compiles `entry` into an executable named `name`. Bun runs in the input
// directory, so relative paths in the pass-through arguments are relative to
// it, like the entry.
export async function compileWithBun({
  bun,
  input,
  entry,
  mode,
  args,
  name,
}: {
  bun: BunInfo;
  input: string;
  entry: string;
  mode: BunMode;
  args: readonly string[];
  name: string;
}): Promise<CompiledBun> {
  const cwd = await fsp.realpath(input);
  const entryPath = path.resolve(cwd, entry);
  const entryStats = await fsp.stat(entryPath).catch(() => undefined);
  if (!entryStats?.isFile()) {
    throw new Error(
      `The entry point ‘${entry}’ is not a file in the input directory ‘${input}’.`,
    );
  }

  const scratch = await createScratchDirectory();
  try {
    const root = path.join(scratch, "root");
    const executable = path.join(root, "app", name);
    const metafile = path.join(scratch, "metafile.json");
    await fsp.mkdir(path.dirname(executable), { recursive: true });
    await run(
      bun.path,
      [
        ...(await isolationFlags(scratch)),
        "build",
        ...args,
        "--compile",
        ...(mode === "aot"
          ? ["--aot"]
          : ["--bytecode", "--format=esm", "--minify", "--trim"]),
        "--no-compile-autoload-bunfig",
        "--no-compile-autoload-dotenv",
        "--no-compile-autoload-tsconfig",
        "--no-compile-autoload-package-json",
        `--metafile=${metafile}`,
        `--outfile=${executable}`,
        entryPath,
      ],
      { cwd, capture: false },
    );
    const { inputs } = JSON.parse(await fsp.readFile(metafile, "utf8"));
    return {
      scratch,
      root,
      executable,
      inputs: Object.keys(inputs).map((file) => file.replace(/\\/g, "/")),
    };
  } catch (error) {
    await fsp.rm(scratch, { recursive: true, force: true });
    throw error;
  }
}
