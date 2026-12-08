import { filterDatedFacts } from "./evidence.js";
import { PROMPT_VERSION } from "./llm_client.js";
import type { StrategistDependencies } from "./strategist.js";
import {
  existingReservation, LeaseExpired, orphanedResponse, timestamp,
  type ExecutionTrace, type Previous, type Receipt, type Reservation, type TraceStore, type Turn
} from "./trace.js";
import type { ResponseEnvelope } from "../contracts/models.js";

// Compatible con un pool PostgreSQL que devuelve una conexión dedicada (por ejemplo, pg.Pool).
export interface PostgresConnection {
  query(statement: string, parameters?: unknown[]): Promise<{ rows: unknown[] }>;
  release(error?: Error): void;
}

export interface PostgresPool {
  connect(): Promise<PostgresConnection>;
}

class PostgresTrace implements TraceStore {
  constructor(private readonly pool: PostgresPool) {}

  private async using<T>(work: (db: PostgresConnection) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    try {
      return await work(db);
    } finally {
      db.release();
    }
  }

  private async transaction<T>(work: (db: PostgresConnection) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    let connectionError: Error | undefined;
    try {
      await db.query("BEGIN");
      const result = await work(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await db.query("ROLLBACK");
      } catch (rollbackError) {
        connectionError = rollbackError instanceof Error ? rollbackError : new Error("ROLLBACK falló.");
      }
      throw error;
    } finally {
      db.release(connectionError);
    }
  }

  async rubric(rubricId?: string): Promise<unknown> {
    return this.using(async db => (await db.query(`
      SELECT r.rubrica_id, COALESCE(jsonb_agg(jsonb_build_object(
          'criterio_id', c.criterio_id, 'peso', c.peso::text, 'regla_id', c.regla_id,
          'parametros', c.parametros, 'orden', c.orden) ORDER BY c.orden)
        FILTER (WHERE c.criterio_id IS NOT NULL), '[]') AS criterios
      FROM ag_est.rubrica r
      LEFT JOIN ag_est.criterio c USING (rubrica_id)
      WHERE ($1::text IS NULL AND r.activa) OR r.rubrica_id = $1
      GROUP BY r.rubrica_id`, [rubricId ?? null])).rows[0]);
  }

  private async insertReceipt(db: PostgresConnection, receipt: Receipt, previousId: string | null) {
    const { id, request: req, hash, startedAt } = receipt;
    await db.query(`
      INSERT INTO ag_est.invocacion
        (invocacion_id, execution_id, iteration, step, business_profile_id, solicitud_original,
         input_recibido, input_hash, profile_version, prompt_version, estado, started_at, invocacion_anterior_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'en_proceso', $11, $12)`,
    [id, req.execution_id, req.iteration, req.step, req.business_profile_id, req.user_request,
      JSON.stringify(req), hash, req.input.context_pack.profile_version ?? null, PROMPT_VERSION, startedAt, previousId]);
  }

  private async finishReceipt(
    db: PostgresConnection, id: string, response: ResponseEnvelope,
    rubricId: string | null, model: string | null, reusedId: string | null, finishedAt = response.finished_at
  ) {
    const selected = response.status === "completed" ? response.output.idea_seleccionada.id : null;
    await db.query(`
      UPDATE ag_est.invocacion
      SET estado = $2, finished_at = $3, rubrica_id = $4, modelo = $5, fuentes_consultadas = $6,
          output_generado = $7, idea_seleccionada_id = $8, agente_siguiente = $9, reutiliza_invocacion_id = $10
      WHERE invocacion_id = $1`,
    [id, response.status, finishedAt, rubricId, model, JSON.stringify(response.data_sources),
      JSON.stringify(response), reusedId ? null : selected, selected ? "AG-BOR" : null, reusedId]);
  }

  async reserve(receipt: Receipt): Promise<Reservation> {
    const { id, request, hash, leaseMs } = receipt;
    const key = [request.execution_id, request.iteration];
    return this.transaction(async db => {
      // Serializa incluso la primera reserva, cuando aún no existe la fila.
      await db.query("SELECT pg_advisory_xact_lock(hashtext($1), $2::int)", key);
      const { rows } = await db.query(`
        SELECT invocacion_id AS id, input_hash AS hash, estado AS state,
          estado = 'en_proceso' AND lease_hasta > clock_timestamp() AS active
        FROM ag_est.turno WHERE execution_id = $1 AND iteration = $2 AND agent_id = 'AG-EST'
        FOR UPDATE`, key);
      const turn = rows[0] as Omit<Turn, "response"> | undefined;
      if (turn) {
        // Leer el sobre después del bloqueo obtiene una instantánea posterior al cierre concurrente.
        const { rows: [row] } = await db.query(`
          SELECT started_at AS started, output_generado AS response, business_profile_id AS profile
          FROM ag_est.invocacion WHERE invocacion_id = $1`, [turn.id]);
        const prior = row as { started: Date | string; response: ResponseEnvelope | null; profile: string };
        if (prior.profile !== request.business_profile_id) return { kind: "conflict", id: turn.id };
        const decision = existingReservation({ ...turn, response: prior.response }, hash);
        if (decision) return decision;
        if (turn.state === "en_proceso") {
          const response = orphanedResponse(request.execution_id, timestamp(new Date(prior.started)));
          await this.finishReceipt(db, turn.id, response, null, null, null);
        }
      }
      const previous = request.iteration === 1 ? null : (await db.query(`
        SELECT v.invocacion_id AS id, v.output_generado AS response, i.propuesta AS proposal
        FROM ag_est.invocacion v JOIN ag_est.idea i ON i.invocacion_id = v.invocacion_id AND i.seleccionada
        WHERE v.execution_id = $1 AND v.iteration < $2 AND v.business_profile_id = $3
          AND v.agent_id = 'AG-EST' AND v.estado = 'completed'
        ORDER BY v.iteration DESC, v.finished_at DESC LIMIT 1`, [...key, request.business_profile_id])).rows[0] as Previous | undefined;
      const previousId = previous?.id ?? turn?.id ?? null;
      await this.insertReceipt(db, receipt, previousId);
      await db.query(`
        INSERT INTO ag_est.turno (execution_id, iteration, agent_id, input_hash, invocacion_id, estado, lease_hasta)
        VALUES ($1, $2, 'AG-EST', $3, $4, 'en_proceso', clock_timestamp() + $5::int * interval '1 millisecond')
        ON CONFLICT (execution_id, agent_id, iteration) DO UPDATE
        SET input_hash = EXCLUDED.input_hash, invocacion_id = EXCLUDED.invocacion_id,
            estado = EXCLUDED.estado, lease_hasta = EXCLUDED.lease_hasta`, [...key, hash, id, leaseMs]);
      return { kind: "acquired", previous: previous ?? null, previousId };
    });
  }

  async record(receipt: Receipt, response: ResponseEnvelope, previousId: string | null, reusedId: string | null) {
    await this.transaction(async db => {
      await this.insertReceipt(db, receipt, previousId);
      const finished = reusedId ? timestamp(new Date(Math.max(Date.now(), Date.parse(receipt.startedAt)))) : response.finished_at;
      await this.finishReceipt(db, receipt.id, response, null, null, reusedId, finished);
    });
  }

  async save(trace: ExecutionTrace): Promise<void> {
    const { receipt: { id, request, hash }, response, rubricId, model, ideas, corrections } = trace;
    return this.transaction(async db => {
      const key = [request.execution_id, request.iteration, id, hash];
      const active = await db.query(`
        SELECT 1 FROM ag_est.turno WHERE execution_id = $1 AND iteration = $2 AND agent_id = 'AG-EST'
          AND invocacion_id = $3 AND input_hash = $4 AND estado = 'en_proceso' AND lease_hasta > clock_timestamp()
        FOR UPDATE`, key);
      if (active.rows.length !== 1) throw new LeaseExpired();
      await this.finishReceipt(db, id, response, rubricId, model, null);

      if (ideas.length > 0) {
        await db.query(`
          INSERT INTO ag_est.idea (invocacion_id, idea_id, propuesta, puntaje, seleccionada)
          SELECT $1, idea_id, propuesta, puntaje, seleccionada
          FROM jsonb_to_recordset($2) AS t(idea_id text, propuesta jsonb, puntaje numeric, seleccionada boolean)`,
        [id, JSON.stringify(ideas.map(({ idea_id, propuesta, puntaje, seleccionada }) =>
          ({ idea_id, propuesta, puntaje, seleccionada })))]);
        await db.query(`
          INSERT INTO ag_est.evaluacion (invocacion_id, idea_id, rubrica_id, criterio_id, nota, peso_aplicado, evidencia)
          SELECT $1, idea_id, $2, criterio_id, nota, peso_aplicado, evidencia
          FROM jsonb_to_recordset($3) AS t(idea_id text, criterio_id text, nota smallint, peso_aplicado numeric, evidencia jsonb)`,
        [id, rubricId, JSON.stringify(ideas.flatMap(idea =>
          idea.evaluaciones.map(row => ({ idea_id: idea.idea_id, ...row }))))]);
        await db.query(`
          INSERT INTO ag_est.hecho_usado (invocacion_id, idea_id, fact_id, uso, fuente, vigencia, texto)
          SELECT $1, idea_id, fact_id, uso, fuente, vigencia, texto
          FROM jsonb_to_recordset($2) AS t(idea_id text, fact_id text, uso text, fuente jsonb, vigencia jsonb, texto text)`,
        [id, JSON.stringify(ideas.flatMap(idea => idea.hechos.map(({ fact, uso }) => ({
          idea_id: idea.idea_id, fact_id: fact.id, uso, fuente: fact.fuente, vigencia: fact.vigencia, texto: fact.texto
        }))))]);
      }

      if (corrections.length > 0) {
        await db.query(`
          INSERT INTO ag_est.correccion (invocacion_id, posicion, hallazgo_original, cambio, fact_ids, resultado)
          SELECT $1, posicion, hallazgo_original, cambio, fact_ids, resultado
          FROM jsonb_to_recordset($2) AS t(posicion integer, hallazgo_original jsonb, cambio text, fact_ids text[], resultado text)`,
        [id, JSON.stringify(corrections)]);
      }
      const updated = await db.query(`
        UPDATE ag_est.turno SET estado = $5, lease_hasta = NULL
        WHERE execution_id = $1 AND iteration = $2 AND agent_id = 'AG-EST'
          AND invocacion_id = $3 AND input_hash = $4 AND lease_hasta > clock_timestamp()
        RETURNING invocacion_id`, [...key, response.status]);
      if (updated.rows.length !== 1) throw new LeaseExpired();
    });
  }
}

export function createPostgresStrategistDependencies(
  pool: PostgresPool, filterValidFacts: StrategistDependencies["filterValidFacts"] = filterDatedFacts
): StrategistDependencies & { traceStore: TraceStore } {
  const traceStore = new PostgresTrace(pool);
  return {
    getActiveRubric: id => traceStore.rubric(id),
    filterValidFacts,
    saveExecutionTrace: (trace: ExecutionTrace) => traceStore.save(trace),
    traceStore
  };
}
