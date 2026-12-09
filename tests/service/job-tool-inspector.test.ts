import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { z } from "zod";

test("a command cannot activate the trusted tool wrapper's inspector by signal", { timeout: 5000 }, async () => {
  const dockerfile = await readFile(new URL("../../packaging/coding-tools/Dockerfile", import.meta.url), "utf8");
  const line = /^ENTRYPOINT (.+)$/m.exec(dockerfile); assert.ok(line);
  const entrypoint = z.array(z.string()).min(2).parse(JSON.parse(line[1]));
  assert.equal(entrypoint[0], "/usr/local/bin/crew-tool-launch"); assert.equal(entrypoint[1], "/usr/local/bin/node"); assert.equal(entrypoint.at(-1), "/opt/crew-tool.mjs");
  // Use the production wrapper's actual Node flags in a disposable process.
  // No repository command, credentials, or other process is inspected.
  const child = spawn(process.execPath, [...entrypoint.slice(2, -1), "--inspect-port=0", "-e",
    'process.stdout.write("ready\\n");setInterval(()=>{},1000)'], { env: {}, stdio: ["ignore", "pipe", "pipe"] });
  let output = "", diagnostics = "";
  child.stdout.on("data", chunk => { output += chunk.toString(); }); child.stderr.on("data", chunk => { diagnostics += chunk.toString(); });
  const exit = new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("close", () => resolve()); });
  try {
    for (let count = 0; count < 100 && !output.includes("ready"); count++) await delay(10);
    assert.match(output, /ready/); assert.equal(child.kill("SIGUSR1"), true);
    await delay(250);
    assert.equal(diagnostics.includes("Debugger listening"), false, "Repository signals must not enable arbitrary evaluation in the wrapper");
    assert.equal(child.exitCode, null); assert.equal(child.signalCode, null);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exit; }
});
