import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { validateRequestEnvelope } from "../contracts/validate.js";
import { assertCompleted, post, retail } from "./helpers.js";

const live = process.env.RUN_LIVE_LLM === "true";

test("LLM real · BP-001 completa una estrategia con evidencia vigente", {
  skip: live ? false : "Requiere RUN_LIVE_LLM=true y AG_EST_LIVE_URL.",
  timeout: 60_000,
}, async t => {
  const endpoint = process.env.AG_EST_LIVE_URL;
  assert.ok(endpoint, "Configura AG_EST_LIVE_URL con la ruta /webhook/ag-est/invoke del despliegue real.");
  const url = new URL(endpoint);
  assert.match(url.protocol, /^https?:$/);
  assert.equal(url.pathname, "/webhook/ag-est/invoke");

  const request = retail();
  const pack = request.input.context_pack;
  const sentAt = new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString().replace("Z", "-04:00");
  const date = sentAt.slice(0, 10);
  request.execution_id = `QA-LIVE-${randomUUID()}`;
  request.sent_at = sentAt;
  pack.fecha_referencia = date;
  pack.promociones_vigentes = [];
  pack.calendario = [];
  pack.facts = pack.facts.filter(({ tipo }) => tipo === "objetivo" || tipo === "disponibilidad");
  const retained = new Set(pack.facts.map(({ id }) => id));
  for (const item of pack.items_foco) {
    item.fact_ids = item.fact_ids.filter((id) => retained.has(id));
    delete item.precio;
    item.promociones_aplicables = [];
  }
  for (const fact of pack.facts) fact.vigencia = { desde: date, hasta: date };
  assert.ok(validateRequestEnvelope(request), JSON.stringify(validateRequestEnvelope.errors));

  t.diagnostic(`execution_id=${request.execution_id}`);
  const result = await post(url.href, JSON.stringify(request), 55_000);
  assertCompleted(result, request);
  assert.ok(result.output.brief.fact_ids.includes("F-ITEM-PRD0254-DISPONIBLE"));
});
