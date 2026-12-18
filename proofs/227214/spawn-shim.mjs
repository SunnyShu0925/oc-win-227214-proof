// Injected via NODE_OPTIONS=--import into the Gateway main process.
// Tees the directory-watch-host worker stdin/stdout protocol to PROOF_SHIM_LOG
// as JSONL without modifying any message. All other spawns pass through untouched.
import cp from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const logPath = process.env.PROOF_SHIM_LOG;
const origSpawn = cp.spawn;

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
            try {
              record("out", JSON.parse(line));
            } catch {
              record("out-raw", line.slice(0, 500));
            }
          }
        });
      }
    }
  } catch {
    // observation must not alter behavior
  }
  return child;
};
syncBuiltinESMExports();
