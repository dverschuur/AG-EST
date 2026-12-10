import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readdirSync } from "node:fs";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  validateBriefOutput, validateContextPack, validateRequestEnvelope, validateResponseEnvelope,
} from "../contracts/validate.js";
import { assertCompleted, assertFailure, fixtureDirectory, post, readFixture, retail, revision } from "./helpers.js";

test("Transporte HTTP de AG-EST", async (t) => {
  const entry = fileURLToPath(new URL("../api/server.ts", import.meta.url));
  const child = spawn(process.execPath, [...process.execArgv, entry], {
    env: { ...process.env, PORT: "0", DATABASE_URL: "", OPENROUTER_API_KEY: "", LLM_API_KEY: "" },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  const exited = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  t.after(async () => {
    child.kill();
    lines.close();
    await exited;
  });

  const firstLine = once(lines, "line", { signal: AbortSignal.timeout(10_000) });
  const [line] = await Promise.race([
    firstLine,
    exited.then(([code]) => assert.fail(`El adaptador terminó con código ${code}. ${stderr}`)),
  ]);
  const port = /puerto (\d+)$/.exec(String(line))?.[1];
  assert.ok(port, String(line));
  const host = `http://127.0.0.1:${port}`;

  await t.test("El servidor directo responde a health y ejecuta el mock y su corrección sin credenciales", async () => {
    const health = await fetch(`${host}/webhook/ag-est/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok", agent_id: "AG-EST", contract_version: "1.0" });

    const url = `${host}/webhook/ag-est-mock/invoke`;
    const request = retail();
    assertCompleted(await post(url, JSON.stringify(request)), request);
    const revised = revision();
    const result = await post(url, JSON.stringify(revised));
    assertCompleted(result, revised);
    assert.equal(result.output.idea_seleccionada.id, "I2");
  });

  await t.test("TC-08 · rechaza JSON roto y un campo obligatorio ausente", async () => {
    const malformed = await post(`${host}/invoke`, '{"execution_id":');
    assertFailure(malformed, "INVALID_INPUT", false);
    assert.match(malformed.execution_id, /^EST-INVALID-[\da-f-]{36}$/i);

    const { step: _step, ...missingStep } = retail();
    const incomplete = await post(`${host}/webhook/ag-est/invoke`, JSON.stringify(missingStep));
    assertFailure(incomplete, "INVALID_INPUT", false);
    assert.equal(incomplete.execution_id, missingStep.execution_id);
    assert.match(incomplete.error?.message ?? "", /step/i);
  });

  await t.test("TC-09 · rechaza una corrección sin hallazgos", async () => {
    const request = revision();
    const url = `${host}/webhook/ag-est/invoke`;
    const empty = await post(url, JSON.stringify({
      ...request, input: { ...request.input, hallazgos: [] },
    }));
    assertFailure(empty, "INVALID_INPUT", false);
    assert.equal(empty.execution_id, request.execution_id);

    const absent = await post(url, JSON.stringify({
      ...request, input: { context_pack: request.input.context_pack },
    }));
    assertFailure(absent, "INVALID_INPUT", false);
    assert.equal(absent.execution_id, request.execution_id);
  });
});

test("TC-12 · todos los fixtures JSON respetan los contratos compartidos", async (t) => {
  const expected = new Map([
    ["request_bp001_retail.json", "request"],
    ["request_bp002_clinica.json", "request"],
    ["request_iteration2_rejected.json", "request"],
    ["response_completed_sample.json", "completed"],
    ["response_needs_info_sample.json", "needs_info"],
    ["response_failed_sample.json", "failed"],
  ]);
  const files = readdirSync(fixtureDirectory).filter((name) => name.endsWith(".json")).sort();
  for (const name of expected.keys()) assert.ok(files.includes(name), `Falta ${name}`);

  for (const name of files) {
    await t.test(name, () => {
      const value = readFixture(name);
      if (name.startsWith("request_")) {
        if (!validateRequestEnvelope(value)) assert.fail(JSON.stringify(validateRequestEnvelope.errors));
        assert.ok(validateContextPack(value.input.context_pack), JSON.stringify(validateContextPack.errors));
        assert.equal(value.input.context_pack.business_profile_id, value.business_profile_id);
        return;
      }
      assert.ok(name.startsWith("response_"), `El nombre debe identificar el sobre: ${name}`);
      if (!validateResponseEnvelope(value)) assert.fail(JSON.stringify(validateResponseEnvelope.errors));
      if (expected.has(name)) assert.equal(value.status, expected.get(name));
      if (value.status === "completed") {
        assert.ok(validateBriefOutput(value.output), JSON.stringify(validateBriefOutput.errors));
        if (name === "response_completed_sample.json") assertCompleted(value, retail());
      }
    });
  }
});
