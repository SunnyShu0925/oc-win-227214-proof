// Injected via NODE_OPTIONS=--import into the Gateway main process.
// Tees the directory-watch-host worker stdin/stdout protocol to PROOF_SHIM_LOG
// as JSONL without modifying any message. All other spawns pass through untouched.
//
// To keep the artifact small on a busy shared runner, ambient filesystem events
// from the ancestor (TEMP) watch are aggregated into per-id counters instead of
// being logged line-by-line. Every control message (open/close/ack/failure) and
// every event that references a watched planner root is still logged verbatim,
// so the retirement / re-admission evidence is complete. Observation never
// alters behavior.
import cp from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const logPath = process.env.PROOF_SHIM_LOG;
const countsPath = process.env.PROOF_SHIM_COUNTS;
const origSpawn = cp.spawn;

// Per-watch-id count of ambient events that were aggregated rather than logged.
const ambientCounts = new Map();
let countsDirty = false;
function flushCounts() {
  if (!countsPath || !countsDirty) return;
  try {
    const obj = {};
    for (const [id, n] of ambientCounts) obj[id] = n;
    fs.writeFileSync(countsPath, JSON.stringify(obj));
    countsDirty = false;
  } catch {
    /* never break the host because of proof logging */
  }
}
const countsTimer = setInterval(flushCounts, 5000);
countsTimer.unref?.();

function record(dir, msg) {
  if (!logPath) return;
  try {
    fs.appendFileSync(
      logPath,
      JSON.stringify({ t: Date.now(), pid: process.pid, dir, msg }) + "\n",
    );
  } catch {
    // never break the host process because of proof logging
  }
}

// An ambient event is a filesystem notification that does NOT reference a watched
// planner root. Those are the busy-TEMP ancestor-watch churn; aggregate them.
function isAmbientEvent(msg) {
  if (!msg || typeof msg !== "object") return false;
  if (!("filename" in msg)) return false; // control message (ack/failure) -> keep
  const fn = typeof msg.filename === "string" ? msg.filename : "";
  return !/openclaw-planner-/i.test(fn);
}

function isWatchHostSpawn(args) {
  return (
    Array.isArray(args) &&
    args.some((a) => typeof a === "string" && a.includes("directory-watch-host.worker"))
  );
}

cp.spawn = function patchedSpawn(command, args, options) {
  const child = origSpawn.call(this, command, args, options);
  try {
    if (isWatchHostSpawn(args)) {
      if (child.stdin && typeof child.stdin.write === "function") {
        const origWrite = child.stdin.write.bind(child.stdin);
        child.stdin.write = function (chunk, ...rest) {
          try {
            for (const line of String(chunk).split("\n")) {
              if (line.trim()) record("in", JSON.parse(line));
            }
          } catch {
            record("in-raw", String(chunk).slice(0, 500));
          }
          return origWrite(chunk, ...rest);
        };
      }
      if (child.stdout) {
        let buffered = "";
        child.stdout.on("data", (chunk) => {
          buffered += String(chunk);
          const lines = buffered.split("\n");
          buffered = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            let msg;
            try {
              msg = JSON.parse(line);
            } catch {
              record("out-raw", line.slice(0, 500));
              continue;
            }
            if (isAmbientEvent(msg)) {
              const id = msg.id ?? -1;
              ambientCounts.set(id, (ambientCounts.get(id) ?? 0) + 1);
              countsDirty = true;
            } else {
              record("out", msg);
            }
          }
        });
      }
      child.on?.("close", flushCounts);
    }
  } catch {
    // observation must not alter behavior
  }
  return child;
};
syncBuiltinESMExports();