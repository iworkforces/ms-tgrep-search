// OpenCode V2 server plugin for the ms-tgrep-search skill.
//
// In a large workspace it advertises the skill, adds a typed `tgrep_search`
// tool, and keeps a private tgrep index current through one supervised
// `tgrep serve`. Elsewhere (small tree, home directory, tgrep older than 1.3.0,
// `enabled: false`) it registers nothing.
//
// Documentation: skills/ms-tgrep-search/references/agent-integration.md

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, openSync, realpathSync } from "node:fs";
import { access, chmod, lstat, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_ID = "ms-tgrep-search";
const TOOL_NAME = "tgrep_search";
const MIN_VERSION = [1, 3, 0];
const COUNT_TIMEOUT_MS = 1500;
const MAX_OUTPUT_BYTES = 50 * 1024;
const MAX_LINE_CHARS = 500;
const MAX_STDERR_CHARS = 4096;
const MAX_CONCURRENT_SEARCHES = 4;
const RESPAWN_DELAY_MS = 5000;
const CRASH_LIMIT = 3;
const CRASH_WINDOW_MS = 10 * 60_000;

// name: [default, min, max, whole]. A number outside the range, or fractional when whole, falls back to the default.
const OPTIONS = {
  enabled: [true],
  minFiles: [10000, 0, Infinity, true],
  server: [true],
  idleMinutes: [30, 0, 10080],
  maxMemoryMB: [1024, 64, 1048576, true],
  maxCpu: [25, 1, 100, true],
  timeoutSeconds: [30, 1, 3600],
  cacheDir: [""],
  binary: [""],
};

const DESCRIPTION =
  "Search file contents in this workspace with tgrep (ripgrep-style regex). Match rows read path:line:text and context rows read path-line-text. " +
  "Prefer it over grep here: a background tgrep server keeps a trigram index, so repeated searches stay fast on large trees. " +
  "Paths are relative to the workspace root and cannot leave it. Ignored files are skipped, and so are hidden files unless hidden is true. " +
  "The result ends with a mode line and an exit line. " +
  'Mode "indexed" answers from the index and can lag edits by a few seconds. ' +
  'Mode "scan" reads the current files; it is used while the server starts, when fresh is true, and when the server is off. ' +
  "Exit 1 means no matches; exit 2 means an error, with details under [stderr].";

const INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["pattern"],
  properties: {
    pattern: { type: "string", minLength: 1, maxLength: 1000, description: "Regular expression, or literal text when fixed is true. One line." },
    paths: { type: "array", maxItems: 20, items: { type: "string", minLength: 1, maxLength: 1024 }, description: "Files or directories relative to the workspace root. Default: the whole workspace." },
    fixed: { type: "boolean", description: "Treat pattern as literal text." },
    caseMode: { type: "string", enum: ["smart", "sensitive", "insensitive"], description: "Case handling. Default: sensitive." },
    word: { type: "boolean", description: "Match whole words only." },
    glob: { type: "array", maxItems: 10, items: { type: "string", minLength: 1, maxLength: 256 }, description: "Globs that narrow the search; prefix one with ! to exclude." },
    type: { type: "string", pattern: "^[A-Za-z0-9_+-]{1,32}$", description: "File type such as rust, py or ts." },
    context: { type: "integer", minimum: 0, maximum: 10, description: "Lines of context around each match." },
    output: { type: "string", enum: ["lines", "files", "count"], description: "lines (default), files (paths only) or count (path:count, matching lines per file)." },
    maxPerFile: { type: "integer", minimum: 1, maximum: 1000, description: "Stop after this many matching lines in each file." },
    hidden: { type: "boolean", description: "Also search hidden files and directories (names that start with a dot)." },
    fresh: { type: "boolean", description: "Scan the current files instead of using the index." },
  },
};

const FIELDS = Object.keys(INPUT_SCHEMA.properties);

const log = (message) => console.error(`${PLUGIN_ID}: ${message}`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function readOptions(raw) {
  const options = {};
  for (const [name, [fallback, min = -Infinity, max = Infinity, whole = false]] of Object.entries(OPTIONS)) {
    const value = raw?.[name];
    const valid = typeof value === typeof fallback && (typeof value !== "number" || (Number.isFinite(value) && value >= min && value <= max && (!whole || Number.isInteger(value))));
    if (value !== undefined && !valid) log(`ignoring option ${name}: expected a ${typeof fallback}${typeof fallback === "number" ? ` between ${min} and ${max}${whole ? ", a whole number" : ""}` : ""}`);
    options[name] = valid ? value : fallback;
  }
  return options;
}

/** Run a short command and collect its output; never rejects. */
function exec(bin, args, { cwd, timeoutMs }) {
  return new Promise((done) => {
    const child = spawn(bin, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      done({ code: null, stdout, stderr, error, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, stdout, stderr, timedOut });
    });
  });
}

async function resolveBinary(option) {
  const dirs = option ? [] : [...(process.env.PATH ?? "").split(":"), "/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".cargo", "bin")];
  const candidates = option ? [option] : dirs.filter(Boolean).map((dir) => join(dir, "tgrep"));
  for (const candidate of candidates) {
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate;
  }
  return null;
}

const contains = (parent, child) => {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/** The gate: is this workspace one where the index pays off? */
async function checkGate(root, options) {
  if (!options.enabled) return { reason: "disabled by the enabled option" };
  const bin = await resolveBinary(options.binary);
  if (!bin) return { reason: options.binary ? `the binary option is not executable: ${options.binary}` : "tgrep was not found on PATH or in the usual install directories" };
  const probe = await exec(bin, ["--version"], { timeoutMs: 2000 });
  const version = /(\d+)\.(\d+)\.(\d+)/.exec(probe.stdout)?.slice(1, 4).map(Number);
  if (!version) return { reason: "the tgrep version could not be read" };
  const differs = MIN_VERSION.findIndex((part, i) => version[i] !== part);
  if (differs >= 0 && version[differs] < MIN_VERSION[differs]) return { reason: `tgrep ${version.join(".")} is older than ${MIN_VERSION.join(".")}` };
  if (contains(root, realpathSync(homedir()))) return { reason: "the workspace is the home directory or contains it" };
  if ((await stat(root)).dev !== (await stat(dirname(root))).dev) return { reason: "the workspace is a mount point" };
  let files = null;
  if (options.minFiles > 0) {
    const counted = await exec(bin, ["count-files", "."], { cwd: root, timeoutMs: COUNT_TIMEOUT_MS });
    if (!counted.timedOut) {
      files = Number.parseInt(counted.stdout, 10);
      if (counted.code !== 0 || !Number.isFinite(files)) return { reason: `count-files failed: ${(counted.stderr || String(counted.error ?? "no output")).split("\n")[0]}` };
      if (files < options.minFiles) return { reason: `${files} files is below minFiles (${options.minFiles})` };
    }
  }
  return { open: true, bin, version: version.join("."), files };
}

/** SKILL.md next to this plugin, split into frontmatter fields and body. */
async function loadSkill() {
  const path = join(dirname(realpathSync(fileURLToPath(import.meta.url))), "..", "..", "skills", PLUGIN_ID, "SKILL.md");
  const text = await readFile(path, "utf8").catch(() => null);
  const parts = text === null ? null : /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  const field = (name) => parts?.[1].match(new RegExp(`^${name}:\\s*(.+)$`, "m"))?.[1].trim();
  const name = field("name");
  const description = field("description");
  return parts && name && description ? { id: PLUGIN_ID, name, description, path, content: parts[2].replace(/^\n+/, "") } : null;
}

/** Private cache directories for one workspace; null when they cannot be trusted. */
async function prepareDirs(cacheDir, key) {
  const base = cacheDir || join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), PLUGIN_ID);
  const mine = (info) => info.isDirectory() && !info.isSymbolicLink() && info.uid === (process.getuid?.() ?? info.uid);
  await mkdir(base, { recursive: true });
  if (!mine(await lstat(base))) return null;
  const keyDir = join(base, key);
  const index = join(keyDir, "index");
  for (const dir of [keyDir, index]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!mine(await lstat(dir))) return null;
    await chmod(dir, 0o700);
  }
  return { index, log: join(keyDir, "serve.log") };
}

function normalize(input) {
  const fail = (message) => {
    throw new Error(`${TOOL_NAME}: ${message}`);
  };
  if (typeof input !== "object" || input === null || Array.isArray(input)) fail("input must be an object");
  for (const key of Object.keys(input)) if (!FIELDS.includes(key)) fail(`unknown field "${key}"`);
  const { pattern, paths = [], glob = [], type, context, output = "lines", maxPerFile, caseMode } = input;
  const bool = (name) => {
    if (input[name] !== undefined && typeof input[name] !== "boolean") fail(`${name} must be true or false`);
    return input[name] === true;
  };
  const strings = (name, value, maxItems, maxLength) => {
    if (!Array.isArray(value) || value.length > maxItems || value.some((item) => typeof item !== "string" || item.length < 1 || item.length > maxLength || item.includes("\0"))) {
      fail(`${name} must be a list of at most ${maxItems} non-empty strings of at most ${maxLength} characters`);
    }
    return value;
  };
  const whole = (name, value, min, max) => {
    if (value !== undefined && !(Number.isInteger(value) && value >= min && value <= max)) fail(`${name} must be an integer from ${min} to ${max}`);
    return value;
  };
  if (typeof pattern !== "string" || pattern.length < 1 || pattern.length > 1000 || /[\0\r\n]/.test(pattern)) fail("pattern must be 1 to 1000 characters on one line");
  if (type !== undefined && (typeof type !== "string" || !/^[A-Za-z0-9_+-]{1,32}$/.test(type))) fail("type must be a file type name such as rust or py");
  if (caseMode !== undefined && !["smart", "sensitive", "insensitive"].includes(caseMode)) fail("caseMode must be smart, sensitive or insensitive");
  if (!["lines", "files", "count"].includes(output)) fail("output must be lines, files or count");
  return {
    pattern,
    paths: strings("paths", paths, 20, 1024),
    fixed: bool("fixed"),
    caseMode,
    word: bool("word"),
    glob: strings("glob", glob, 10, 256),
    type,
    context: whole("context", context, 0, 10),
    output,
    maxPerFile: whole("maxPerFile", maxPerFile, 1, 1000),
    hidden: bool("hidden"),
    fresh: bool("fresh"),
  };
}

function searchFlags(request) {
  const flags = [];
  if (request.fixed) flags.push("-F");
  if (request.caseMode) flags.push({ smart: "-S", sensitive: "-s", insensitive: "-i" }[request.caseMode]);
  if (request.word) flags.push("-w");
  if (request.hidden) flags.push("--hidden");
  for (const glob of request.glob) flags.push(`--glob=${glob}`);
  if (request.type) flags.push(`--type=${request.type}`);
  if (request.context !== undefined) flags.push(`--context=${request.context}`);
  if (request.output === "files") flags.push("-l");
  if (request.output === "count") flags.push("-c");
  if (request.maxPerFile !== undefined) flags.push(`--max-count=${request.maxPerFile}`);
  return flags;
}

/** A path inside the workspace, as tgrep should see it (relative to the root). */
async function confine(root, path) {
  const escapes = () => new Error(`${TOOL_NAME}: path escapes the workspace: ${path}`);
  const wanted = resolve(root, path);
  if (!contains(root, wanted)) throw escapes();
  const real = await realpath(wanted).catch(() => null);
  if (real === null) throw new Error(`${TOOL_NAME}: path not found: ${path}`);
  if (!contains(root, real)) throw escapes();
  return relative(root, real) || ".";
}

const clip = (head, overflow) => {
  if (overflow === 0) return head;
  const high = head.charCodeAt(MAX_LINE_CHARS - 1) >= 0xd800 && head.charCodeAt(MAX_LINE_CHARS - 1) <= 0xdbff;
  const cut = high ? MAX_LINE_CHARS - 1 : MAX_LINE_CHARS;
  return `${head.slice(0, cut)} ...[+${head.length - cut + overflow} chars]`;
};

/** Run one search with an output cap, a timeout and abort support. */
function runTgrep(bin, args, { cwd, timeoutMs, signal }) {
  return new Promise((done, fail) => {
    if (signal.aborted) return fail(signal.reason);
    const child = spawn(bin, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const lines = [];
    let bytes = 0;
    let head = "";
    let overflow = 0;
    let stderr = "";
    let capped = false;
    let timedOut = false;
    const stop = () => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 1000).unref();
    };
    const push = () => {
      const text = clip(head, overflow);
      head = "";
      overflow = 0;
      const size = Buffer.byteLength(text) + 1;
      if (bytes + size > MAX_OUTPUT_BYTES) {
        capped = true;
        stop();
        return;
      }
      bytes += size;
      lines.push(text);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    };
    signal.addEventListener("abort", stop, { once: true });
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      for (let start = 0; start < chunk.length && !capped; ) {
        const end = chunk.indexOf("\n", start);
        const piece = chunk.slice(start, end < 0 ? chunk.length : end);
        const room = MAX_LINE_CHARS - head.length;
        head += piece.slice(0, room);
        overflow += piece.length - Math.min(piece.length, room);
        if (end < 0) return;
        push();
        start = end + 1;
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-MAX_STDERR_CHARS).replace(/^[\udc00-\udfff]/, "");
    });
    child.on("error", (error) => {
      finish();
      fail(error);
    });
    child.on("close", (code) => {
      finish();
      if (signal.aborted) return fail(signal.reason);
      if ((head || overflow) && !capped) push();
      done({ text: lines.join("\n"), stderr: stderr.trim(), code, capped, timedOut });
    });
  });
}

function formatResult(result, mode, timeoutSeconds) {
  const out = [];
  if (result.text) out.push(result.text);
  if (result.capped) out.push("[truncated: 50 KiB output limit; narrow the pattern, paths or glob]");
  if (result.stderr) out.push(`[stderr]\n${result.stderr}`);
  out.push(`[mode: ${mode}]`);
  if (result.capped) out.push("[stopped: output limit]");
  else if (result.timedOut) out.push(`[stopped: timed out after ${timeoutSeconds}s]`);
  else if (result.code === null) out.push("[stopped: signal]");
  else out.push(result.code === 0 ? "[exit 0]" : result.code === 1 ? "[exit 1: no matches]" : `[exit ${result.code}: error]`);
  return out.join("\n");
}

function semaphore(max) {
  let active = 0;
  const waiting = [];
  return {
    async acquire(signal) {
      signal.throwIfAborted();
      if (active < max) {
        active++;
        return;
      }
      await new Promise((granted, refused) => {
        const entry = {};
        const onAbort = () => {
          waiting.splice(waiting.indexOf(entry), 1);
          refused(signal.reason);
        };
        entry.granted = () => {
          signal.removeEventListener("abort", onAbort);
          granted();
        };
        waiting.push(entry);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    },
    release() {
      const next = waiting.shift();
      if (next) next.granted();
      else active--;
    },
  };
}

/**
 * Owns at most one `tgrep serve` for this workspace. States: off, starting,
 * running (ready), stopping (idle stop in progress), adopted (someone else's
 * server, never signalled), degraded (too many crashes, or no way to start),
 * disabled (no server wanted or no private directory), closed.
 */
function createSupervisor({ bin, root, dirs, options }) {
  let state = options.server && dirs ? "off" : "disabled";
  let child = null;
  let stopping = null;
  let ready = false;
  let lastExit = 0;
  let idleTimer = null;
  let inflight = 0;
  const exits = [];

  async function serverStatus() {
    const result = await exec(bin, ["status", "--index-path", dirs.index, root], { cwd: root, timeoutMs: 2000 });
    const text = result.stdout + result.stderr;
    const up = /^\s*PID:\s+\d+/m.test(text);
    const caughtUp = up && /Last successful reconcile:\s+(?!never)\S/.test(text) && /Indexing:\s+complete/.test(text) && /Reconcile:\s+idle/.test(text) && /Reconcile pending:\s+no/.test(text);
    return { up, caughtUp };
  }

  function start() {
    ready = false;
    const fd = openSync(dirs.log, "w", 0o600);
    let proc;
    try {
      proc = spawn(bin, ["serve", "--index-path", dirs.index, "--max-memory", String(options.maxMemoryMB), "--max-cpu", String(options.maxCpu), root], {
        cwd: root,
        stdio: ["ignore", fd, fd],
      });
    } finally {
      closeSync(fd);
    }
    proc.unref();
    child = proc;
    state = "starting";
    const killOnHostExit = () => proc.kill("SIGTERM");
    process.once("exit", killOnHostExit);
    const startedAt = Date.now();
    proc.once("error", (error) => {
      log(`the server could not start: ${error.message}`);
      if (child === proc) child = null;
      state = "degraded";
    });
    proc.once("exit", async (code, signalName) => {
      process.off("exit", killOnHostExit);
      if (child === proc) child = null;
      ready = false;
      if (stopping === proc || state === "closed") return;
      const lockHeldByLiveServer = code === 2 && Date.now() - startedAt < 2000 && (await serverStatus()).up;
      if (state === "closed") return;
      if (lockHeldByLiveServer) {
        state = "adopted";
        log("another tgrep server already owns this index; using it without signalling it");
        return;
      }
      const now = Date.now();
      lastExit = now;
      exits.push(now);
      while (now - exits[0] > CRASH_WINDOW_MS) exits.shift();
      if (exits.length >= CRASH_LIMIT) {
        state = "degraded";
        log(`the server exited ${exits.length} times in 10 minutes; scanning without the index until the plugin reloads (see ${dirs.log})`);
      } else {
        state = "off";
        log(`the server exited (${code ?? signalName}); it restarts on a later search`);
      }
    });
  }

  async function stopChild() {
    const proc = child;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    stopping = proc;
    const exited = new Promise((done) => proc.once("exit", done));
    proc.kill("SIGTERM");
    if (await Promise.race([exited.then(() => true), sleep(5000).then(() => false)])) return;
    proc.kill("SIGKILL");
    await Promise.race([exited, sleep(1000)]);
  }

  function armIdle() {
    clearTimeout(idleTimer);
    if (!options.idleMinutes || !child || state === "stopping") return;
    idleTimer = setTimeout(async () => {
      if (inflight > 0) return armIdle();
      if (!child) return;
      log("idle: stopping the server");
      state = "stopping";
      await stopChild();
      if (state !== "closed") state = "off";
    }, options.idleMinutes * 60_000);
    idleTimer.unref();
  }

  return {
    get usable() {
      return state === "starting" || state === "running" || state === "adopted";
    },
    begin() {
      inflight++;
      clearTimeout(idleTimer);
    },
    end() {
      inflight--;
      armIdle();
    },
    /** Start the server on first use; the caller does not wait for it. */
    ensure() {
      if (state !== "off" || Date.now() - lastExit < RESPAWN_DELAY_MS) return;
      try {
        start();
      } catch (error) {
        state = "degraded";
        log(`the server could not start: ${error.message}; scanning without the index until the plugin reloads`);
      }
    },
    /** True once the server has finished its startup reconcile (see agent-integration.md). */
    async isReady() {
      if (!this.usable) return false;
      if (ready && state !== "adopted") return true;
      const { up, caughtUp: ok } = await serverStatus();
      if (ok && this.usable) {
        ready = true;
        if (state === "starting") state = "running";
      } else if (!up && state === "adopted") {
        state = "off";
      }
      return ok;
    },
    async close() {
      state = "closed";
      clearTimeout(idleTimer);
      await stopChild();
    },
  };
}

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const options = readOptions(ctx.options);
    const root = await realpath(ctx.location.directory);
    const gate = await checkGate(root, options);
    if (!gate.open) {
      log(`not active in ${root}: ${gate.reason}`);
      return;
    }
    const { bin } = gate;
    const key = createHash("sha256").update(`${root}\n${gate.version}`).digest("hex").slice(0, 16);
    const dirs = options.server
      ? await prepareDirs(options.cacheDir, key).catch((error) => {
          log(`could not prepare the cache directory: ${error.message}`);
          return null;
        })
      : null;
    if (options.server && !dirs) log("the cache directory is not usable; searching without the index server");
    const supervisor = createSupervisor({ bin, root, dirs, options });
    const controller = new AbortController();
    const slots = semaphore(MAX_CONCURRENT_SEARCHES);
    const running = new Set();

    async function search(request, paths, signal) {
      await slots.acquire(signal);
      supervisor.begin();
      try {
        supervisor.ensure();
        const reason = request.fresh ? "fresh requested" : !supervisor.usable ? "server off" : (await supervisor.isReady()) ? null : "index warming up";
        const args = [...(reason ? ["--no-index"] : ["--index-path", dirs.index]), "-n", "-H", ...searchFlags(request), `--regexp=${request.pattern}`, ...(paths.length ? ["--", ...paths] : [])];
        const result = await runTgrep(bin, args, { cwd: root, timeoutMs: options.timeoutSeconds * 1000, signal });
        return { content: formatResult(result, reason ? `scan - ${reason}` : "indexed", options.timeoutSeconds) };
      } finally {
        supervisor.end();
        slots.release();
      }
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: TOOL_NAME,
        description: DESCRIPTION,
        input: INPUT_SCHEMA,
        options: { codemode: false },
        async execute(input, context) {
          const request = normalize(input);
          const paths = await Promise.all(request.paths.map((path) => confine(root, path)));
          const signal = context?.signal ? AbortSignal.any([controller.signal, context.signal]) : controller.signal;
          const job = search(request, paths, signal);
          running.add(job);
          try {
            return await job;
          } finally {
            running.delete(job);
          }
        },
      });
    });

    const skill = await loadSkill();
    if (skill) await ctx.skill.transform((editor) => editor.add(skill));
    else log("SKILL.md was not found next to the plugin; the skill is not registered");
    log(`active in ${root} (tgrep ${gate.version}, ${gate.files ?? "many"} files, server ${dirs ? "on" : "off"})`);

    return async () => {
      controller.abort(new Error(`${PLUGIN_ID} was unloaded`));
      await Promise.allSettled(running);
      await supervisor.close();
    };
  },
};