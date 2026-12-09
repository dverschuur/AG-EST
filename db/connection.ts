import { Pool, type PoolClient } from "pg";
import type { Criterion, ScoringRubric } from "./trace.js";

let pool: Pool | undefined;
export function database(): Pool {
  if (!process.env.DATABASE_URL) throw new Error("Falta DATABASE_URL");
  return pool ??= new Pool({ connectionString: process.env.DATABASE_URL, allowExitOnIdle: true, connectionTimeoutMillis: 3000, statement_timeout: 5000 });
}

export async function transaction<T>(run: (client: PoolClient) => Promise<T>, pool = database()): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { discard = true; }
    throw error;
  } finally {
    client.release(discard);
  }
}

// Serializa también el primer INSERT, cuando todavía no existe una fila de turno.
// Ambos extremos toman el bloqueo antes de leer turno e invocación en la misma instantánea.
export async function lockTurn(client: PoolClient, executionId: string, iteration: number): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    [JSON.stringify([executionId, "AG-EST", iteration])]);
}

export async function readRubric(client: Pool | PoolClient, id: string | undefined, activeOnly: boolean): Promise<ScoringRubric> {
  const { rows } = await client.query<Criterion & { descripcion: string; rubrica_id: string }>(`
    SELECT r.rubrica_id, r.descripcion, c.criterio_id, c.peso::float8, c.regla_id, c.parametros, c.orden
    FROM ag_est.rubrica r JOIN ag_est.criterio c USING (rubrica_id)
    WHERE ($1::text IS NULL OR r.rubrica_id = $1) AND (r.activa OR NOT $2) ORDER BY c.orden`, [id, activeOnly]);
  if (!rows.length) throw new Error("Rúbrica no disponible: " + id);
  return { rubrica_id: rows[0]!.rubrica_id, descripcion: rows[0]!.descripcion,
    criterios: rows.map(({ descripcion: _descripcion, rubrica_id: _id, ...criterion }) => criterion) };
}
