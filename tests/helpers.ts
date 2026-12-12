import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import type { RequestEnvelope, ResponseEnvelope } from "../contracts/models.js";
import { validateRequestEnvelope, validateResponseEnvelope } from "../contracts/validate.js";
import { createMockServer, mockInvokePath } from "../mocks/server.js";

export const fixtureDirectory = new URL("../mocks/", import.meta.url);

export function readFixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(name, fixtureDirectory), "utf8"));
}

function readRequest(name: string): RequestEnvelope {
  const value = readFixture(name);
  if (validateRequestEnvelope(value)) return value;
  assert.fail(`${name}: ${JSON.stringify(validateRequestEnvelope.errors)}`);
}

export const retail = () => readRequest("request_bp001_retail.json");
export const clinic = () => readRequest("request_bp002_clinica.json");
export const revision = () => readRequest("request_iteration2_rejected.json");

export function retailForWeekend() {
  const request = retail();
  request.user_request = "Crea una imagen 4:5 con disponibilidad y precio del Conjunto deportivo DryMove para este fin de semana.";
  request.input.context_pack.interpretacion_solicitud!.ventana = {
    desde: "2026-11-14", hasta: "2026-11-15",
  };
  return request;
}

export const auditFinding = {
  criterio: "estrategia", detalle: "Priorizar una ficha visual del producto.", severidad: "media",
};

export async function post(url: string, body: string, timeout = 5_000): Promise<ResponseEnvelope> {
  const response = await fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json" }, body,
    signal: AbortSignal.timeout(timeout),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^application\/json\b/i);
  const value: unknown = await response.json();
  if (validateResponseEnvelope(value)) return value;
  assert.fail(JSON.stringify(validateResponseEnvelope.errors));
}

export async function startMock(t: TestContext, strategy?: Parameters<typeof createMockServer>[0]) {
  const server = createMockServer(strategy);
  t.after(() => {
    const closed = once(server, "close");
    server.close();
    return closed;
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}${mockInvokePath}`;
  return (request: RequestEnvelope) => post(url, JSON.stringify(request));
}

export function assertCompleted(
  result: ResponseEnvelope,
  request: RequestEnvelope,
): asserts result is Extract<ResponseEnvelope, { status: "completed" }> {
  assert.equal(result.execution_id, request.execution_id);
  if (result.status === "failed") {
    const { code, message, retryable } = result.error;
    assert.fail(`${result.execution_id} devolvió failed/${code} (retryable=${retryable}). ${message}`);
  }
  if (result.status === "needs_info") {
    assert.fail(`${result.execution_id} devolvió needs_info. ${result.output.missing_info.join(" | ")}`);
  }
  assert.equal(result.error, null);
  const { ideas, idea_seleccionada: winner, brief } = result.output;
  const pack = request.input.context_pack;
  const facts = new Set(pack.facts.map(({ id }) => id));
  assert.deepEqual(ideas.map(({ id }) => id).sort(), ["I1", "I2", "I3"]);
  assert.deepEqual(winner, ideas.find(({ id }) => id === winner.id));
  assert.equal(winner.puntaje, Math.max(...ideas.map(({ puntaje }) => puntaje)));
  assert.equal(brief.formato, winner.formato);
  assert.deepEqual(brief.tono, pack.tono);
  assert.deepEqual(brief.restricciones, pack.restricciones);

  const idsUsed = [brief, ...ideas, ...result.data_sources].flatMap(({ fact_ids }) => fact_ids);
  for (const id of idsUsed) assert.ok(facts.has(id), `Hecho ajeno al perfil: ${id}`);
  for (const id of brief.fact_ids) {
    assert.ok(winner.fact_ids.includes(id), `Hecho del brief ajeno a la idea ganadora: ${id}`);
  }
}

export function assertFailure(
  result: ResponseEnvelope,
  code: NonNullable<ResponseEnvelope["error"]>["code"],
  retryable: boolean,
) {
  assert.equal(result.status, "failed");
  assert.equal(result.output, null);
  assert.equal(result.error.code, code);
  assert.equal(result.error.retryable, retryable);
}
