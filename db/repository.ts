import { isDeepStrictEqual } from "node:util";
import type { Pool, PoolClient } from "pg";
import type { Fact, Idea, ResponseEnvelope } from "../contracts/models.js";
import type { TracedIdea } from "../core/trace.js";
import { validateResponseEnvelope } from "../contracts/validate.js";
import { database, lockTurn, readRubric, transaction } from "./connection.js";
import { contractTime, filterValidFacts, inputHash, verifyScores,
  type ExecutionTraceRecord, type ScoringRubric } from "./trace.js";

export { beginExecution, type Reservation } from "./reservation.js";
export { evaluateIdea, filterValidFacts, scoreIdea, type ContextFact, type Correction, type Criterion,
  type Evaluation, type ExecutionTraceRecord, type ScoringRubric } from "./trace.js";

export function getActiveRubric(rubricId?: string, pool = database()): Promise<ScoringRubric> {
  return readRubric(pool, rubricId, rubricId === undefined);
}

export async function recordInvalidInput(input: unknown, response: Extract<ResponseEnvelope, { status: "failed" }>) {
  await database().query(`INSERT INTO ag_est.invocacion
    (execution_id, input_recibido, started_at, finished_at, estado, output_generado)
    VALUES ($1,$2,$3,$4,'failed',$5)`,
    [response.execution_id, JSON.stringify(input), response.started_at, response.finished_at, response]);
}

async function saveIdeas(client: PoolClient, trace: ExecutionTraceRecord,
    response: Extract<ResponseEnvelope, { status: "completed" }>, rubric: ScoringRubric, audit?: TracedIdea[]) {
  verifyScores(response, rubric, trace.evaluaciones);
  const { ideas, idea_seleccionada: winner, brief } = response.output;
  const { valid } = filterValidFacts(trace.input_recibido.input.context_pack.facts, response.finished_at);
  const facts = new Map(valid.map(fact => [fact.id, fact]));
  const sources = new Set(response.data_sources.flatMap(source => source.fact_ids));
  const used: { idea_id: string; fact_id: string; uso: string; fuente: Fact["fuente"];
    vigencia: Fact["vigencia"]; texto: string }[] = [];
  function useFacts(idea: Idea, ids: string[], uso: "estrategico" | "publicable") {
    for (const fact_id of ids) {
      const fact = facts.get(fact_id);
      if (!fact || !sources.has(fact_id)) throw new Error("Falta evidencia vigente o fuente consultada: " + fact_id);
      used.push({ idea_id: idea.id, fact_id, uso, fuente: fact.fuente, vigencia: fact.vigencia, texto: fact.texto });
    }
  }
  for (const idea of ideas) {
    const detail = audit?.find(row => row.idea_id === idea.id);
    if (audit && !detail) throw new Error("Falta la auditoría de " + idea.id);
    if (detail) {
      for (const { fact, uso } of detail.hechos) useFacts(idea, [fact.id], uso);
    } else {
      useFacts(idea, idea.fact_ids, "estrategico");
      if (idea.id === winner.id) useFacts(idea, brief.fact_ids, "publicable");
    }
  }
  const proposals = ideas.map(idea => ({
    id: idea.id, puntaje: idea.puntaje,
    propuesta: audit?.find(row => row.idea_id === idea.id)?.propuesta ?? idea
  }));

  const id = trace.invocacion_id;
  await client.query(`INSERT INTO ag_est.idea (invocacion_id, idea_id, propuesta, puntaje, seleccionada)
    SELECT $1, idea->>'id', idea->'propuesta', (idea->>'puntaje')::numeric, idea->>'id'=$3
    FROM jsonb_array_elements($2) AS idea`, [id, JSON.stringify(proposals), winner.id]);
  // La configuración inmutable identifica también los parámetros usados para emitir cada nota.
  await client.query(`INSERT INTO ag_est.evaluacion
      (invocacion_id, idea_id, rubrica_id, criterio_id, nota, peso_aplicado, evidencia)
    SELECT $1, e.idea_id, c.rubrica_id, c.criterio_id, e.nota, c.peso, e.evidencia
    FROM jsonb_to_recordset($2) e(idea_id text, criterio_id text, nota smallint, evidencia jsonb)
    JOIN ag_est.criterio c ON c.rubrica_id=$3 AND c.criterio_id=e.criterio_id`,
    [id, JSON.stringify(trace.evaluaciones), rubric.rubrica_id]);
  await client.query(`INSERT INTO ag_est.hecho_usado (invocacion_id, idea_id, fact_id, uso, fuente, vigencia, texto)
    SELECT $1, h.* FROM jsonb_to_recordset($2) h(idea_id text, fact_id text, uso text, fuente jsonb, vigencia jsonb, texto text)`,
    [id, JSON.stringify(used)]);
}

async function saveCorrections(client: PoolClient, trace: ExecutionTraceRecord) {
  const { hallazgos, context_pack } = trace.input_recibido.input;
  if (trace.estado === "completed" && trace.correcciones.length !== hallazgos.length) {
    throw new Error("Se requiere un resultado por hallazgo");
  }
  const facts = new Set(context_pack.facts.map(fact => fact.id));
  for (const correction of trace.correcciones) {
    const original = hallazgos[correction.posicion];
    if (!Number.isInteger(correction.posicion) || original === undefined || !correction.resultado.trim() ||
        correction.fact_ids.some(id => !facts.has(id))) throw new Error("Corrección sin hallazgo, resultado o evidencia");
    await client.query(`INSERT INTO ag_est.correccion (invocacion_id,posicion,hallazgo_original,cambio,fact_ids,resultado)
      VALUES ($1,$2,$3,$4,$5,$6)`, [trace.invocacion_id, correction.posicion, JSON.stringify(original),
      correction.cambio, correction.fact_ids, correction.resultado]);
  }
}

export async function saveExecutionTrace(trace: ExecutionTraceRecord,
    audit?: { ideas: TracedIdea[]; model: string | null; promptVersion: string }, pool?: Pool): Promise<void> {
  const response = trace.output_generado;
  if (!response || !validateResponseEnvelope(response) || response.execution_id !== trace.execution_id ||
      trace.estado !== response.status || trace.finished_at !== response.finished_at ||
      trace.started_at !== response.started_at || !isDeepStrictEqual(response.data_sources, trace.fuentes_consultadas)) {
    throw new Error("Sobre final incompatible con la traza");
  }
  await transaction(async client => {
    await lockTurn(client, trace.execution_id, trace.iteration);
    const { rows: [owner] } = await client.query<{
      invocacion_id: string; input_hash: string; input_recibido: ExecutionTraceRecord["input_recibido"];
      rubrica_id: string; started_at: Date; estado: string; output_generado: ResponseEnvelope | null; live: boolean;
    }>(`SELECT t.invocacion_id, t.input_hash, t.estado, i.rubrica_id, i.input_recibido, i.started_at, i.output_generado,
      t.lease_hasta > clock_timestamp() AS live FROM ag_est.turno t JOIN ag_est.invocacion i USING (invocacion_id)
      WHERE t.execution_id=$1 AND t.agent_id='AG-EST' AND t.iteration=$2 FOR UPDATE OF t`, [trace.execution_id, trace.iteration]);
    if (!owner || owner.invocacion_id !== trace.invocacion_id || owner.input_hash !== inputHash(trace.input_recibido) ||
        !isDeepStrictEqual(trace.input_recibido, owner.input_recibido) || trace.rubrica_id !== owner.rubrica_id ||
        trace.business_profile_id !== owner.input_recibido.business_profile_id ||
        trace.solicitud_original !== owner.input_recibido.user_request || trace.started_at !== contractTime(owner.started_at)) {
      throw new Error("La traza no corresponde a la reserva");
    }
    if (owner.estado !== "en_proceso") {
      if (isDeepStrictEqual(response, owner.output_generado)) return;
      throw new Error("El turno ya tiene otro resultado");
    }
    if (!owner.live) throw new Error("Venció la reserva del turno");
    const ids = new Set(owner.input_recibido.input.context_pack.facts.map(f => f.id));
    if (response.data_sources.some(source => source.fact_ids.some(id => !ids.has(id)))) throw new Error("Fuente ajena al contexto");
    if (response.status === "completed") {
      const rubric = await readRubric(client, owner.rubrica_id, false);
      await saveIdeas(client, trace, response, rubric, audit?.ideas);
    } else if (trace.evaluaciones.length) throw new Error("Las evaluaciones requieren una terna completada");
    await saveCorrections(client, trace);
    await client.query(`UPDATE ag_est.invocacion SET estado=$2, finished_at=$3, output_generado=$4,
      fuentes_consultadas=$5, idea_seleccionada_id=$6, agente_siguiente=$7, modelo=$8, prompt_version=$9 WHERE invocacion_id=$1`,
      [trace.invocacion_id, response.status, response.finished_at, response, JSON.stringify(response.data_sources),
        response.status === "completed" ? response.output.idea_seleccionada.id : null,
        response.status === "completed" ? "AG-BOR" : null, audit?.model ?? null, audit?.promptVersion ?? null]);
    const updated = await client.query(`UPDATE ag_est.turno SET estado=$2, lease_hasta=NULL
      WHERE invocacion_id=$1 AND lease_hasta > clock_timestamp()`, [trace.invocacion_id, response.status]);
    if (!updated.rowCount) throw new Error("Venció la reserva antes de confirmar");
  }, pool);
}

export async function getExecutionHistory(executionId: string, pool = database()): Promise<ExecutionTraceRecord[]> {
  type DbTrace = Omit<ExecutionTraceRecord, "started_at" | "finished_at"> & { started_at: Date; finished_at: Date | null };
  const { rows } = await pool.query<DbTrace>(`
    SELECT i.invocacion_id,i.invocacion_anterior_id,i.reutiliza_invocacion_id,i.execution_id,i.iteration,
      i.business_profile_id,i.solicitud_original,i.input_recibido,coalesce(i.rubrica_id, original.rubrica_id) AS rubrica_id,
      i.started_at,i.finished_at,i.estado,i.fuentes_consultadas,i.output_generado,
      coalesce((SELECT jsonb_agg(jsonb_build_object('idea_id', e.idea_id, 'criterio_id', e.criterio_id,
        'nota', e.nota, 'evidencia', e.evidencia) ORDER BY e.idea_id,c.orden)
        FROM ag_est.evaluacion e JOIN ag_est.criterio c USING (rubrica_id, criterio_id)
        WHERE e.invocacion_id=coalesce(i.reutiliza_invocacion_id,i.invocacion_id)), '[]') AS evaluaciones,
      coalesce((SELECT jsonb_agg(jsonb_build_object('posicion', h.posicion, 'cambio', h.cambio,
        'fact_ids', h.fact_ids, 'resultado', h.resultado) ORDER BY h.posicion) FROM ag_est.correccion h
        WHERE h.invocacion_id=coalesce(i.reutiliza_invocacion_id,i.invocacion_id)), '[]') AS correcciones
    FROM ag_est.invocacion i LEFT JOIN ag_est.invocacion original ON original.invocacion_id=i.reutiliza_invocacion_id
    WHERE i.execution_id=$1 AND i.agent_id='AG-EST' ORDER BY i.iteration,i.started_at,i.invocacion_id`, [executionId]);
  return rows.map(row => ({ ...row, started_at: contractTime(row.started_at),
    finished_at: row.finished_at && contractTime(row.finished_at) }));
}
