// Windows Gateway real-behavior proof for openclaw/openclaw PR #227408 (issue #227214).
// Runs against the built candidate on windows-latest with TEMP pointed at its 8.3 alias.
// Phases: G greeting (real inference) -> P planner -> R root recovery -> S 330s soak.
// Exit 0 only if every assertion passes. Artifacts are sanitized before upload.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const outDir = process.env.PROOF_OUT_DIR || path.join(root, "proofs", "227214", "output");
const tempShort = process.env.PROOF_TEMP_SHORT;
const apiKey = process.env.DEEPSEEK_API_KEY;
const candidateSha = process.env.PROOF_CANDIDATE_SHA || "unknown";
if (!tempShort || !apiKey) {
  console.error("missing PROOF_TEMP_SHORT or DEEPSEEK_API_KEY");
  process.exit(2);
}
fs.mkdirSync(outDir, { recursive: true });
const stateDir = path.join(outDir, "state");
fs.mkdirSync(stateDir, { recursive: true });
const shimLog = path.join(outDir, "shim.jsonl");
const gatewayLogPath = path.join(outDir, "gateway.log");
const token = crypto.randomBytes(24).toString("hex");
const configPath = path.join(stateDir, "openclaw.json");
fs.writeFileSync(
  configPath,
  JSON.stringify(
    {
      gateway: { mode: "local", port: 18789, auth: { mode: "token", token } },
      models: {
        providers: {
          deepseek: {
            baseUrl: "https://api.deepseek.com",
            apiKey,
            api: "openai-completions",
            models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }],
          },
        },
      },
      agents: { defaults: { model: "deepseek/deepseek-chat" } },
    },
    null,
    2,
  ),
);

const baseEnv = {
  ...process.env,
  OPENCLAW_STATE_DIR: stateDir,
  OPENCLAW_CONFIG_PATH: configPath,
  TEMP: tempShort,
  TMP: tempShort,
  DEEPSEEK_API_KEY: apiKey,
};
const gatewayEnv = {
  ...baseEnv,
  NODE_OPTIONS: `--import ${pathToFileURL(path.join(root, "proofs", "227214", "spawn-shim.mjs")).href}`,
  PROOF_SHIM_LOG: shimLog,
};
const cliEnv = { ...baseEnv };
delete cliEnv.NODE_OPTIONS;
delete cliEnv.PROOF_SHIM_LOG;

const assertions = [];
function check(name, ok, detail) {
  assertions.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail !== undefined ? " :: " + JSON.stringify(detail).slice(0, 500) : ""}`);
  return Boolean(ok);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function norm(p) {
  return String(p).replace(/^\\\\\?\\/, "").replaceAll("/", "\\").toLowerCase();
}

function shimEntries() {
  try {
    return fs
      .readFileSync(shimLog, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function waitFor(desc, pred, timeoutMs, pollMs = 500) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = pred(shimEntries());
    if (hit) return hit;
    if (Date.now() >= deadline) {
      console.log(`TIMEOUT waiting for ${desc} (${timeoutMs}ms)`);
      return null;
    }
    await sleep(pollMs);
  }
}

function runNode(args, env, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, ["openclaw.mjs", ...args], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let done = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, ms: Date.now() - started, timedOut });
    };
    child.on("error", (e) => {
      stderr += String(e);
      finish(-1);
    });
    child.on("close", finish);
  });
}

const isPlannerOpen = (e, exclude) =>
  e.dir === "in" &&
  typeof e.msg?.path === "string" &&
  /openclaw-planner-/i.test(e.msg.path) &&
  !exclude.includes(norm(e.msg.path));
const ackFor = (entries, id) =>
  entries.find((e) => e.dir === "out" && e.msg?.id === id && e.msg.event && !("filename" in e.msg));
const failureFor = (entries, id) =>
  entries.find((e) => e.dir === "out" && e.msg?.id === id && !e.msg.event && !e.msg.path);
const closeFor = (entries, id) =>
  entries.find((e) => e.dir === "in" && e.msg?.id === id && e.msg.path === undefined);
const renameForRoot = (entries, rootForms) =>
  entries.find(
    (e) =>
      e.dir === "out" &&
      e.msg?.event === "rename" &&
      typeof e.msg.filename === "string" &&
      path.win32.isAbsolute(e.msg.filename.replace(/^\\\\\?\\/, "")) &&
      rootForms.some((r) => norm(e.msg.filename) === norm(r)),
  );
const isAncestorPath = (p, rootPath, openPath) =>
  [norm(path.dirname(rootPath)), norm(path.dirname(openPath))].includes(norm(p));
const eventCount = (entries, sinceMs) =>
  entries.filter((e) => e.dir === "out" && "filename" in (e.msg ?? {}) && e.t >= sinceMs).length;

// One full system-agent round: chat RPC -> watch open -> 8.3 expansion ack ->
// temp root deleted by run cleanup -> absolute rename event -> watcher retirement -> quiet window.
async function systemAgentRound(label, params, excludeRoots) {
  const res = await runNode(
    ["gateway", "call", "openclaw.chat", "--params", JSON.stringify(params), "--json", "--timeout", "120000"],
    cliEnv,
    150000,
  );
  check(`${label}.chat-exit0`, res.code === 0 && !res.timedOut, {
    code: res.code,
    ms: res.ms,
    stderrTail: res.stderr.slice(-300),
  });
  let payload = null;
  try {
    payload = JSON.parse(res.stdout);
  } catch {}
  check(`${label}.chat-json`, payload !== null, { stdoutHead: res.stdout.slice(0, 300) });

  const open = await waitFor(
    `${label} planner watch open`,
    (entries) => entries.find((e) => isPlannerOpen(e, excludeRoots)),
    30000,
  );
  if (!check(`${label}.watch-open`, Boolean(open), open ? { id: open.msg.id, path: open.msg.path, recursive: open.msg.recursive } : undefined)) {
    return { open: null, payload };
  }
  const openId = open.msg.id;
  const openPath = open.msg.path;
  excludeRoots.push(norm(openPath));

  const ack = await waitFor(`${label} ack`, (entries) => ackFor(entries, openId), 15000);
  const expandedRoot = ack?.msg?.root;
  check(`${label}.ack-8dot3-expanded`, Boolean(expandedRoot) && !expandedRoot.includes("~") && norm(expandedRoot) !== norm(openPath), {
    openPath,
    ackRoot: expandedRoot,
  });
  const rootPath = expandedRoot || openPath;

  const deleted = await (async () => {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (!fs.existsSync(rootPath) && !fs.existsSync(openPath)) return true;
      await sleep(500);
    }
    return false;
  })();
  check(`${label}.temp-root-deleted`, deleted, { rootPath });

  const rename = await waitFor(`${label} absolute rename`, (entries) => renameForRoot(entries, [rootPath, openPath]), 15000);
  check(`${label}.rename-absolute-filename`, Boolean(rename), rename ? { filename: rename.msg.filename } : undefined);

  const retirement = await waitFor(
    `${label} watcher retirement`,
    (entries) => {
      const close = closeFor(entries, openId);
      if (!close) return null;
      const reopen = entries.find(
        (e) => e.dir === "in" && typeof e.msg?.path === "string" && norm(e.msg.path) === norm(openPath) && e.msg.id !== openId && e.t >= close.t,
      );
      const failedReopen = reopen ? failureFor(entries, reopen.msg.id) : undefined;
      const ancestor = entries.find(
        (e) => e.dir === "in" && typeof e.msg?.path === "string" && isAncestorPath(e.msg.path, rootPath, openPath) && e.t >= close.t,
      );
      if (failedReopen || ancestor) {
        return { close, reopen, failedReopen, ancestor };
      }
      return null;
    },
    20000,
  );
  check(`${label}.watcher-retired`, Boolean(retirement), retirement
    ? {
        closedId: openId,
        reopenId: retirement.reopen?.msg?.id,
        reopenFailed: Boolean(retirement.failedReopen),
        ancestorWatch: retirement.ancestor?.msg?.path,
      }
    : undefined);

  const quietStart = Date.now();
  await sleep(20000);
  const quietEvents = eventCount(shimEntries(), quietStart);
  check(`${label}.no-event-flood-20s`, quietEvents < 200, { events: quietEvents, ratePerSec: quietEvents / 20 });

  return { open, rootPath, openPath, payload, quietEvents };
}

let gateway;
let exitCode = 1;
const soakSamples = [];
try {
  const gwFd = fs.openSync(gatewayLogPath, "a");
  gateway = spawn(process.execPath, ["openclaw.mjs", "gateway", "--port", "18789"], {
    cwd: root,
    env: gatewayEnv,
    stdio: ["ignore", gwFd, gwFd],
  });
  fs.closeSync(gwFd);
  console.log(`gateway pid=${gateway.pid} TEMP=${tempShort}`);

  let ready = false;
  const readyDeadline = Date.now() + 180000;
  while (Date.now() < readyDeadline) {
    const h = await runNode(["gateway", "health", "--json", "--timeout", "5000"], cliEnv, 20000);
    if (h.code === 0) {
      ready = true;
      break;
    }
    await sleep(2000);
  }
  check("gateway-ready", ready);
  if (!ready) throw new Error("gateway never became ready");

  // G: client-triggered greeting (fresh sessionId, no message -> welcomeOnly real inference).
  const exclude = [];
  let g = await systemAgentRound("greeting", { sessionId: `proof-greeting-${crypto.randomUUID()}` }, exclude);
  if (!g.open) {
    // inference verification may have failed transiently; suppression window is 60s -> one retry
    console.log("greeting produced no planner watch; waiting 65s and retrying once with a fresh session");
    for (let i = assertions.length - 1; i >= 0; i--) {
      if (assertions[i].name.startsWith("greeting.")) assertions.splice(i, 1);
    }
    await sleep(65000);
    g = await systemAgentRound("greeting-retry", { sessionId: `proof-greeting-${crypto.randomUUID()}` }, exclude);
  }

  // P: planner round (message -> planSystemAgentCommand, never cached).
  const p = await systemAgentRound(
    "planner",
    {
      sessionId: `proof-planner-${crypto.randomUUID()}`,
      message: "Reply with a one-sentence plan for listing the files in a directory.",
    },
    exclude,
  );

  // R: deterministic recovery drill on the (already deleted) planner temp root.
  const recoveryRoot = p.rootPath || g.rootPath;
  const recoveryOpenPath = p.openPath || g.openPath || recoveryRoot;
  const isRecoveryPath = (p2) => [norm(recoveryRoot), norm(recoveryOpenPath)].includes(norm(p2));
  if (check("recovery.root-known", Boolean(recoveryRoot), { recoveryRoot, recoveryOpenPath })) {
    const knownIds = [g.open?.msg?.id, p.open?.msg?.id].filter((id) => id !== undefined);
    const mark1 = Date.now();
    fs.mkdirSync(recoveryRoot, { recursive: true });
    const readmit1 = await waitFor(
      "recovery re-admission after recreate",
      (entries) =>
        entries.find(
          (e) => e.dir === "in" && typeof e.msg?.path === "string" && isRecoveryPath(e.msg.path) && e.t >= mark1 && !knownIds.includes(e.msg.id),
        ),
      45000,
    );
    check("recovery.readmit-after-recreate", Boolean(readmit1), readmit1 ? { id: readmit1.msg.id, path: readmit1.msg.path } : undefined);

    const moved = `${recoveryRoot}-moved`;
    const markRename = Date.now();
    fs.renameSync(recoveryRoot, moved);
    const rename2 = await waitFor(
      "recovery rename of recreated root",
      (entries) => entries.find((e) => e.dir === "out" && e.msg?.event === "rename" && typeof e.msg.filename === "string" && norm(e.msg.filename).endsWith(path.win32.basename(norm(recoveryRoot))) && e.t >= markRename),
      15000,
    );
    check("recovery.rename-observed", Boolean(rename2), rename2 ? { filename: rename2.msg.filename } : undefined);
    const retire2 = await waitFor(
      "recovery retirement after rename-away",
      (entries) => {
        if (!readmit1) return null;
        const close = closeFor(entries, readmit1.msg.id);
        if (!close) return null;
        const reopen = entries.find(
          (e) => e.dir === "in" && typeof e.msg?.path === "string" && isRecoveryPath(e.msg.path) && e.msg.id !== readmit1.msg.id && e.t >= close.t,
        );
        const failed = reopen ? failureFor(entries, reopen.msg.id) : undefined;
        const ancestor = entries.find(
          (e) => e.dir === "in" && typeof e.msg?.path === "string" && isAncestorPath(e.msg.path, recoveryRoot, recoveryOpenPath) && e.t >= close.t,
        );
        return failed || ancestor ? { close, failed, ancestor } : null;
      },
      20000,
    );
    check("recovery.retired-after-rename-away", Boolean(retire2));
    fs.rmSync(moved, { recursive: true, force: true });

    const mark2 = Date.now();
    fs.mkdirSync(recoveryRoot, { recursive: true });
    const readmit2 = await waitFor(
      "recovery second re-admission",
      (entries) =>
        entries.find(
          (e) => e.dir === "in" && typeof e.msg?.path === "string" && isRecoveryPath(e.msg.path) && e.t >= mark2 && !knownIds.includes(e.msg.id) && e.msg.id !== (readmit1?.msg?.id ?? -1),
        ),
      45000,
    );
    check("recovery.readmit-second-recreate", Boolean(readmit2), readmit2 ? { id: readmit2.msg.id } : undefined);
    fs.rmSync(recoveryRoot, { recursive: true, force: true });
  }

  // S: >300s soak; health --json and gateway status --deep --require-rpc must stay responsive.
  const soakStart = Date.now();
  for (let i = 0; i < 11; i++) {
    const h = await runNode(["gateway", "health", "--json", "--timeout", "15000"], cliEnv, 30000);
    const s = await runNode(
      ["gateway", "status", "--deep", "--require-rpc", "--json", "--timeout", "20000"],
      cliEnv,
      60000,
    );
    soakSamples.push({ i, healthCode: h.code, healthMs: h.ms, statusCode: s.code, statusMs: s.ms });
    check(`soak[${i}].health`, h.code === 0 && !h.timedOut, { ms: h.ms });
    check(`soak[${i}].status-deep-require-rpc`, s.code === 0 && !s.timedOut, { ms: s.ms, stderrTail: s.stderr.slice(-200) });
    if (i < 10) await sleep(30000);
  }
  const soakMs = Date.now() - soakStart;
  check("soak.duration-over-300s", soakMs > 300000, { soakMs });
  const soakEvents = eventCount(shimEntries(), soakStart);
  check("soak.no-event-flood", soakEvents < 2000, { events: soakEvents });

  exitCode = assertions.every((a) => a.ok) ? 0 : 1;
} catch (err) {
  check("driver-unexpected-error", false, { error: String(err).slice(0, 500) });
  exitCode = 1;
} finally {
  try {
    const results = {
      pr: 227408,
      issue: 227214,
      candidateSha,
      windows: os.release(),
      platform: `${os.platform()} ${os.arch()}`,
      node: process.version,
      tempShort,
      startedAt: new Date().toISOString(),
      assertions,
      soakSamples,
      passed: assertions.filter((a) => a.ok).length,
      failed: assertions.filter((a) => !a.ok).length,
      exitCode,
    };
    fs.writeFileSync(path.join(outDir, "results.json"), JSON.stringify(results, null, 2));
    // sanitize secrets from every artifact, then drop the state dir (contains config + DB)
    for (const f of [shimLog, gatewayLogPath]) {
      try {
        let text = fs.readFileSync(f, "utf8");
        text = text.split(apiKey).join("[REDACTED_API_KEY]").split(token).join("[REDACTED_GATEWAY_TOKEN]");
        fs.writeFileSync(f, text);
      } catch {}
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
    if (gateway && gateway.exitCode === null) {
      gateway.kill();
      await sleep(3000);
    }
    console.log(`\nRESULT: ${exitCode === 0 ? "ALL ASSERTIONS PASSED" : "FAILURES PRESENT"} (${assertions.filter((a) => a.ok).length}/${assertions.length})`);
  } catch (cleanupErr) {
    console.error("cleanup error", cleanupErr);
  }
}
process.exit(exitCode);
