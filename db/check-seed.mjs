// Ejecutar contra una base de verificación con schema.sql y seed_criteria.sql aplicados.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { beginExecution, evaluateIdea, filterValidFacts, getActiveRubric, getExecutionHistory, saveExecutionTrace }
  from "../dist/db/repository.js";

const sql = new Client({ connectionString: process.env.DATABASE_URL });
await sql.connect();
try {
  const version = (await sql.query("SHOW server_version")).rows[0].server_version;
  assert.match(version, /^18\./);
  const rubric = await getActiveRubric();
  assert.equal(rubric.rubrica_id, "EST-R1");
  assert.deepEqual(rubric.criterios.map(c => c.peso), [35, 30, 20, 15]);
  assert.deepEqual(rubric.criterios[1].parametros.campos, ["necesidades", "intereses"]);
  const fact = { id: "F-ITEM-001", texto: "Servicio disponible", fuente: { tabla: "catalogo", ref: "001" },
    vigencia: { desde: null, hasta: null } };
  const day = { ...fact, vigencia: { desde: "2026-11-11", hasta: "2026-11-11" } };
  assert.deepEqual(filterValidFacts([day, fact], "2026-11-12T03:59:59Z").valid, [day, fact]);
  assert.deepEqual(filterValidFacts([day], "2026-11-12T04:00:00Z").expired, [day]);
  assert.deepEqual(filterValidFacts([day], "2026-11-10").expired, [day]);
  const request = { contract_version: "1.0", execution_id: "DB-CHECK-" + randomUUID(), step: 2, iteration: 1,
    agent_id: "AG-EST", business_profile_id: "BP-CHECK", user_request: "Presentar el servicio al segmento.",
    sent_at: "2026-11-11T10:00:00-04:00", input: { hallazgos: [], context_pack: {
      empresa: { nombre: "Empresa de prueba" }, industria: "Servicios", objetivos: [{ texto: "Difusión" }],
      items_foco: [], promociones_vigentes: [], audiencia: [{ nombre: "Familias" }], tono: { voz: "informativa" },
      restricciones: {}, facts: [fact], gaps: [] } } };

  function complete(reservation, corrections = []) {
    assert.equal(reservation.kind, "started");
    const { trace } = reservation;
    const evaluaciones = [];
    const ideas = ["I1", "I2", "I3"].map((id, index) => {
      const scored = evaluateIdea(rubric, id, (rule, params) => {
        const campo = index ? null : "necesidades";
        const nota = rule === "ajuste_segmento" && !params.campos.includes(campo) ? 1 : 2;
        return { nota, evidencia: { regla: rule, campo, fact_ids: [fact.id] } };
      });
      evaluaciones.push(...scored.evaluaciones);
      return { id, titulo: "Propuesta " + id, objetivo: "Difusión", audiencia: "Familias", formato: "4:5",
        puntaje: scored.puntaje, fact_ids: [fact.id] };
    });
    const sources = [{ source: "catalogo", ref: "001", fact_ids: [fact.id] },
      { source: "ag_est.rubrica", ref: rubric.rubrica_id, fact_ids: [] }];
    const response = { contract_version: "1.0", execution_id: trace.execution_id, agent_id: "AG-EST",
      started_at: trace.started_at, finished_at: trace.started_at, status: "completed", error: null, warnings: [],
      data_sources: sources, output: { ideas, idea_seleccionada: ideas[0], justificacion_estrategica: "Mayor ajuste.",
        brief: { tipo_pieza: "imagen_unica", formato: "4:5", mensaje_clave: fact.texto, cta: "Consulte",
          tono: { voz: "informativa" }, restricciones: {}, fact_ids: [fact.id] } } };
    return { ...trace, estado: response.status, finished_at: response.finished_at, output_generado: response,
      fuentes_consultadas: sources, evaluaciones, correcciones: corrections };
  }

  const starts = await Promise.all([beginExecution(request), beginExecution(request)]);
  assert.equal(starts.filter(res => res.kind === "started").length, 1);
  assert.equal(starts.find(res => res.kind === "reply").response.error.retryable, true);
  const trace = complete(starts.find(res => res.kind === "started"));
  const invalid = structuredClone(trace);
  invalid.evaluaciones[0].nota = 1.5;
  await assert.rejects(saveExecutionTrace(invalid), /Nota/);
  await saveExecutionTrace(trace);
  await saveExecutionTrace(trace);
  const replay = await beginExecution({ ...request, sent_at: "2026-11-12T10:00:00-04:00" });
  assert.deepEqual(replay, { kind: "reply", response: trace.output_generado });
  assert.equal((await beginExecution({ ...request, user_request: "Cambio" })).response.error.code, "INVALID_INPUT");
  const correction = await beginExecution({ ...request, iteration: 2, input: { ...request.input, hallazgos: ["Aclarar el CTA"] } });
  const revised = complete(correction, [{ posicion: 0, cambio: "Se precisó el CTA", fact_ids: [fact.id], resultado: "aplicado" }]);
  await assert.rejects(saveExecutionTrace({ ...revised, correcciones: [] }), /hallazgo/);
  assert.equal((await sql.query("SELECT count(*)::int AS n FROM ag_est.idea WHERE invocacion_id=$1",
    [revised.invocacion_id])).rows[0].n, 0);
  await saveExecutionTrace(revised);
  const history = await getExecutionHistory(request.execution_id);
  const first = history.find(row => row.invocacion_id === trace.invocacion_id);
  assert.deepEqual(first.output_generado, trace.output_generado);
  assert.deepEqual(first.evaluaciones, trace.evaluaciones);
  const last = history.at(-1);
  assert.equal(last.invocacion_anterior_id, trace.invocacion_id);
  assert.deepEqual(last.correcciones, revised.correcciones);
  const detail = (await sql.query(`SELECT
    (SELECT count(*)::int FROM ag_est.idea WHERE invocacion_id=$1) AS ideas,
    (SELECT count(*)::int FROM ag_est.idea WHERE invocacion_id=$1 AND seleccionada) AS ganadoras,
    (SELECT count(*)::int FROM ag_est.evaluacion WHERE invocacion_id=$1) AS notas,
    (SELECT count(*)::int FROM ag_est.hecho_usado WHERE invocacion_id=$1 AND uso='estrategico') AS estrategicos,
    (SELECT count(*)::int FROM ag_est.hecho_usado WHERE invocacion_id=$1 AND uso='publicable') AS publicables,
    (SELECT hallazgo_original FROM ag_est.correccion WHERE invocacion_id=$1) AS hallazgo`, [last.invocacion_id])).rows[0];
  assert.deepEqual(detail, { ideas: 3, ganadoras: 1, notas: 12, estrategicos: 3, publicables: 1, hallazgo: "Aclarar el CTA" });
  const nextRequest = { ...request, iteration: 3, input: correction.trace.input_recibido.input };
  const stale = complete(await beginExecution(nextRequest), revised.correcciones);
  await sql.query("UPDATE ag_est.turno SET lease_hasta=clock_timestamp() WHERE invocacion_id=$1", [stale.invocacion_id]);
  await assert.rejects(saveExecutionTrace(stale), /Venció/);
  const replacement = complete(await beginExecution(nextRequest), revised.correcciones);
  await assert.rejects(saveExecutionTrace(stale), /reserva/);
  await saveExecutionTrace(replacement);
  const attempts = (await getExecutionHistory(request.execution_id)).filter(row => row.iteration === 3);
  assert.equal(attempts.find(row => row.invocacion_id === stale.invocacion_id).output_generado.error.code, "TIMEOUT");
  assert.equal(attempts.find(row => row.invocacion_id === replacement.invocacion_id).estado, "completed");
  console.log(JSON.stringify({ postgres: version, rubrica: rubric.rubrica_id, execution_id: request.execution_id,
    iteraciones: [...new Set([...history, ...attempts].map(row => row.iteration))],
    puntajes: first.output_generado.output.ideas.map(i => i.puntaje),
    ...detail, reenvio: "mismo sobre", rollback: "verificado", reserva_vencida: "recuperada" }));
} finally {
  await sql.end();
}
