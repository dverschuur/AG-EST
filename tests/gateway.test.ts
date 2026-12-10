import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { test, type TestContext } from "node:test";
import type { RequestEnvelope, ResponseEnvelope } from "../contracts/models.js";
import { createGateway } from "../api/gateway.js";
import { createHttpServer } from "../api/server.js";
import { assertCompleted, assertFailure, clinic, post } from "./helpers.js";

async function listen(t: TestContext, server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

test("El adaptador conserva el cuerpo original y la correlación al pasar por n8n", async t => {
  const invalid: { body: unknown; response: ResponseEnvelope }[] = [];
  const worker = await listen(t, createHttpServer({
    async executeStrategist(request: RequestEnvelope) {
      return {
        contract_version: "1.0", agent_id: "AG-EST", execution_id: request.execution_id,
        status: "needs_info", output: { missing_info: ["Confirme los datos."] },
        error: null, warnings: [], data_sources: [], started_at: request.sent_at, finished_at: request.sent_at
      };
    },
    async recordInvalidInput(body, response) { invalid.push({ body, response }); }
  }, { forwarded: true }));
  const upstream = await listen(t, createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const result = await fetch(worker + req.url, req.method === "POST"
      ? { method: "POST", headers: { "Content-Type": "application/json" }, body: Buffer.concat(chunks) }
      : {});
    res.writeHead(result.status, { "Content-Type": "application/json" }).end(await result.text());
  }));
  const gateway = await listen(t, createGateway(upstream));
  const health = await fetch(gateway + "/webhook/ag-est/health");
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "ok", agent_id: "AG-EST", contract_version: "1.0" });

  const request = clinic();
  const real = gateway + "/webhook/ag-est/invoke";
  const mock = gateway + "/webhook/ag-est-mock/invoke";
  assert.equal((await post(real, JSON.stringify(request))).status, "needs_info");
  assertCompleted(await post(mock, JSON.stringify(request)), request);
  assert.equal(invalid.length, 0);

  const broken = '{"execution_id":';
  const failed = await post(real, broken);
  assertFailure(failed, "INVALID_INPUT", false);
  assert.match(failed.execution_id, /^EST-INVALID-/);
  assert.deepEqual(invalid, [{ body: { raw_base64: Buffer.from(broken).toString("base64") }, response: failed }]);
  assert.equal((await fetch(gateway + "/rest/settings")).status, 404);
});

test("El adaptador devuelve sobres válidos si n8n falla o se agota el plazo", async t => {
  const request = clinic();
  const unavailable = await listen(t, createServer((_req, res) => res.writeHead(500).end()));
  const failing = await listen(t, createGateway(unavailable));
  const response = await post(failing + "/webhook/ag-est/invoke", JSON.stringify(request));
  assertFailure(response, "EXTERNAL_API_ERROR", true);
  assert.equal(response.execution_id, request.execution_id);
  assert.equal((await fetch(failing + "/webhook/ag-est/health")).status, 503);

  const stalled = await listen(t, createServer((_req, _res) => {}));
  const timingOut = await listen(t, createGateway(stalled, 200));
  const timeout = await post(timingOut + "/webhook/ag-est/invoke", JSON.stringify(request));
  assertFailure(timeout, "TIMEOUT", true);
  assert.equal(timeout.execution_id, request.execution_id);
});

test("El servidor directo limita el tiempo de respuesta aunque el núcleo siga ocupado", async t => {
  let finish: (response: ResponseEnvelope) => void;
  const execution = new Promise<ResponseEnvelope>(resolve => { finish = resolve; });
  const worker = await listen(t, createHttpServer({
    executeStrategist: () => execution,
    async recordInvalidInput() {}
  }, { timeoutMs: 250 }));
  const request = clinic();
  const response = await post(worker + "/webhook/ag-est/invoke", JSON.stringify(request));
  finish!(response);
  assertFailure(response, "TIMEOUT", true);
  assert.equal(response.execution_id, request.execution_id);
});
