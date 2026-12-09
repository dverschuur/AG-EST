import type { Pool, PoolClient } from "pg";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import type { ContractError, RequestEnvelope, ResponseEnvelope } from "../contracts/models.js";
import type { Previous } from "../core/trace.js";
import { validateRequestEnvelope, validateResponseEnvelope } from "../contracts/validate.js";
import { lockTurn, transaction } from "./connection.js";
import { contractTime, filterValidFacts, inputHash, type ExecutionTraceRecord } from "./trace.js";

export type Reservation =
  | { kind: "started"; trace: ExecutionTraceRecord; previous: Previous | null }
  | { kind: "reply"; response: ResponseEnvelope };

function failure(id: string, start: string, end: string, error: ContractError): ResponseEnvelope {
  return { contract_version: "1.0", execution_id: id, agent_id: "AG-EST", status: "failed",
    data_sources: [], warnings: [], started_at: start, finished_at: end, error, output: null };
}

async function closeReceipt(client: PoolClient, id: string, response: ResponseEnvelope, end: string,
    reused: string | null = null): Promise<void> {
  await client.query(`UPDATE ag_est.invocacion SET estado=$2, finished_at=$3, output_generado=$4,
    fuentes_consultadas=$5, reutiliza_invocacion_id=$6 WHERE invocacion_id=$1`,
    [id, response.status, end, response, JSON.stringify(response.data_sources), reused]);
}

interface Turn {
  invocacion_id: string;
  input_hash: string;
  estado: ExecutionTraceRecord["estado"];
  output_generado: ResponseEnvelope | null;
  started_at: Date;
  live: boolean;
  business_profile_id: string;
  rubrica_id: string | null;
}

export async function beginExecution(request: RequestEnvelope,
    { rubricId, leaseMs = 45_000, id: receiptId = randomUUID(), waitMs = 0, cacheValid }: {
      rubricId?: string; leaseMs?: number; id?: string; waitMs?: number;
      cacheValid?: (output: Extract<ResponseEnvelope, { status: "completed" }>["output"]) => boolean;
    } = {}, pool?: Pool): Promise<Reservation> {
  if (!validateRequestEnvelope(request)) throw new Error("Sobre de entrada inválido");
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new Error("Duración de reserva inválida");
  const facts = request.input.context_pack.facts;
  const profile = request.input.context_pack.business_profile_id;
  if ((profile !== undefined && profile !== request.business_profile_id) ||
      new Set(facts.map(fact => fact.id)).size !== facts.length) throw new Error("Perfil o identificadores de hechos inválidos");
  const { execution_id, iteration, business_profile_id, user_request } = request;
  const hash = inputHash(request);
  const deadline = performance.now() + waitMs;
  let opened = false;
  const reserve = () => transaction(async client => {
    await lockTurn(client, execution_id, iteration);
    const { rows: [turn] } = await client.query<Turn>(`SELECT t.*, i.output_generado, i.started_at, i.rubrica_id, i.business_profile_id,
      t.lease_hasta > clock_timestamp() AS live FROM ag_est.turno t
      JOIN ag_est.invocacion i USING (invocacion_id)
      WHERE t.execution_id=$1 AND t.agent_id='AG-EST' AND t.iteration=$2 FOR UPDATE OF t`, [execution_id, iteration]);
    const { rows: [clock] } = await client.query<{ now: Date }>("SELECT clock_timestamp() AS now");
    const now = contractTime(clock!.now);
    const prior = iteration > 1 ? (await client.query<Previous>(`
      SELECT v.invocacion_id AS id, v.output_generado AS response, i.propuesta AS proposal
      FROM ag_est.invocacion v JOIN ag_est.idea i ON i.invocacion_id=v.invocacion_id AND i.seleccionada
      WHERE v.execution_id=$1 AND v.business_profile_id=$2 AND v.iteration < $3 AND v.estado='completed'
      ORDER BY v.iteration DESC, v.finished_at DESC LIMIT 1`, [execution_id, business_profile_id, iteration])).rows[0] : undefined;
    const previous = turn?.invocacion_id ?? prior?.id ?? null;
    if (!opened) await client.query(`
      INSERT INTO ag_est.invocacion (invocacion_id, execution_id, iteration, step, business_profile_id, solicitud_original,
        input_recibido, input_hash, profile_version, started_at, estado, invocacion_anterior_id)
      VALUES ($11,$1,$2,$3,$4,$5,$6,$7,$8,$9,'en_proceso',$10)`,
      [execution_id, iteration, request.step, business_profile_id, user_request, request, hash,
        request.input.context_pack.profile_version, now, previous, receiptId]);
    const id = receiptId;
    const reply = async (response: ResponseEnvelope, reused?: string): Promise<Reservation> => {
      await closeReceipt(client, id, response, now, reused);
      return { kind: "reply", response };
    };
    const fail = (code: ContractError["code"], message: string, retryable = false) =>
      reply(failure(execution_id, now, now, { code, message, retryable }));

    if (turn && turn.business_profile_id !== business_profile_id) return fail("INVALID_INPUT", "El turno pertenece a otro perfil");
    if (turn?.estado === "en_proceso" && turn.live) {
      if (turn.input_hash !== hash) return fail("INVALID_INPUT", "Turno en proceso con otra entrada");
      if (performance.now() < deadline) return null;
      return fail("TIMEOUT", "Turno en proceso", true);
    }
    if (turn?.estado === "completed" && turn.input_hash !== hash) return fail("INVALID_INPUT", "Turno completado con otra entrada");
    const cached = turn?.output_generado;
    if (turn?.input_hash === hash && cached && !(cached.status === "failed" && cached.error.retryable)) {
      if (!validateResponseEnvelope(cached) || cached.execution_id !== execution_id ||
          Date.parse(cached.finished_at) < Date.parse(cached.started_at)) throw new Error("Sobre guardado inválido");
      if (cached.status === "completed") {
        const expired = new Set(filterValidFacts(facts, now).expired.map(fact => fact.id));
        if ((cacheValid && !cacheValid(cached.output)) || [...cached.output.ideas, cached.output.brief].some(item => item.fact_ids.some(f => expired.has(f)))) {
          return reply({ ...cached, started_at: now, finished_at: now, status: "needs_info",
            output: { missing_info: ["Actualice la evidencia cuya vigencia ya terminó."] } });
        }
      }
      return reply(cached, turn.invocacion_id);
    }

    if (iteration > 1 && !prior) {
      await client.query(`INSERT INTO ag_est.correccion (invocacion_id,posicion,hallazgo_original,resultado)
        SELECT $1, posicion - 1, hallazgo, 'failed'
        FROM jsonb_array_elements($2) WITH ORDINALITY AS h(hallazgo,posicion)`,
        [id, JSON.stringify(request.input.hallazgos)]);
      return fail("DATA_NOT_FOUND", "Falta la estrategia anterior del perfil");
    }
    const rubric = await client.query<{ rubrica_id: string }>(
      "SELECT rubrica_id FROM ag_est.rubrica WHERE ($1::text IS NULL OR rubrica_id=$1) AND activa FOR SHARE", [rubricId]);
    if (!rubric.rowCount) return fail("DATA_NOT_FOUND", "Falta la rúbrica activa");
    if (turn?.estado === "en_proceso") {
      await closeReceipt(client, turn.invocacion_id, failure(execution_id, contractTime(turn.started_at), now,
        { code: "TIMEOUT", message: "Venció la reserva del turno", retryable: true }), now);
    }
    const version = rubric.rows[0]!.rubrica_id;
    // Al tomar el turno después de esperar, conservar la hora de recepción para el sobre y el cierre.
    const updated = await client.query<{ started_at: Date }>(
      "UPDATE ag_est.invocacion SET rubrica_id=$2, invocacion_anterior_id=$3 WHERE invocacion_id=$1 RETURNING started_at",
      [id, version, previous]);
    await client.query(`INSERT INTO ag_est.turno (execution_id,agent_id,iteration,input_hash,invocacion_id,estado,lease_hasta)
      VALUES ($1,'AG-EST',$2,$3,$4,'en_proceso',clock_timestamp() + $5 * interval '1 millisecond')
      ON CONFLICT (execution_id,agent_id,iteration) DO UPDATE SET input_hash=excluded.input_hash,
      invocacion_id=excluded.invocacion_id, estado=excluded.estado, lease_hasta=excluded.lease_hasta`,
      [execution_id, iteration, hash, id, leaseMs]);
    return { kind: "started", previous: prior ?? null, trace: { invocacion_id: id, invocacion_anterior_id: previous, reutiliza_invocacion_id: null,
      execution_id, iteration, business_profile_id, solicitud_original: user_request, input_recibido: request,
      rubrica_id: version, started_at: contractTime(updated.rows[0]!.started_at), finished_at: null, estado: "en_proceso",
      fuentes_consultadas: [], output_generado: null, evaluaciones: [], correcciones: [] } } satisfies Reservation;
  }, pool);
  for (;;) {
    const result = await reserve();
    if (result) return result;
    opened = true;
    await delay(120);
  }
}
