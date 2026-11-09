import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("job screening rounds persist and can be reordered", {
  timeout: 20_000,
  skip: !process.env.LIFEPANE_SERVER_TESTS
}, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "lifepane-work-process-"));
  const port = 19478;
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["server.js"], {
    env: {
      ...process.env,
      PORT: String(port),
      LIFE_PORTAL_DATA_DIR: dataDir,
      LIFE_PORTAL_ENV_PATH: join(dataDir, "missing.env"),
      LIFEPANE_AGENT_PAUSED: "1",
      LIFEPANE_AUTOPILOT_SKIP_REFRESH: "1",
      LIFEPANE_DISABLE_WAKE_LOCK: "1"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  const started = new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk) => {
      if (String(chunk).includes("Lifepane running")) resolve();
    });
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`Server exited before the test with ${code}`)));
  });

  try {
    await started;
    const createdResponse = await fetch(`${origin}/api/work/applications`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        company: "Round Trip",
        role: "Engineer",
        status: "Screen",
        process: ["Applied", "Recruiter Screen", "Technical Screen"]
      })
    });
    assert.equal(createdResponse.status, 201);
    const created = await createdResponse.json();
    const application = created.applications.find((item) => item.company === "Round Trip");
    assert.deepEqual(application.process, ["Applied", "Recruiter Screen", "Technical Screen"]);

    const reordered = ["Applied", "Technical Screen", "Hiring Manager Screen", "Final Interview"];
    const patchResponse = await fetch(`${origin}/api/work/applications/${application.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ process: reordered })
    });
    assert.equal(patchResponse.status, 200);
    const patched = await patchResponse.json();
    assert.deepEqual(patched.applications.find((item) => item.id === application.id).process, reordered);

    const invalidResponse = await fetch(`${origin}/api/work/applications/${application.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ process: "not-an-array" })
    });
    assert.equal(invalidResponse.status, 400);
  } finally {
    if (child.exitCode === null) {
      const stopped = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await stopped;
    }
    rmSync(dataDir, { recursive: true, force: true });
  }
});
