import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  DataSource, Fact, Idea, JsonObject, JsonValue, RequestEnvelope, ResponseEnvelope,
} from "../contracts/models.js";

export type ContextFact = Fact;
export interface Criterion {
  criterio_id: string;
  peso: number;
  regla_id: string;
  parametros: JsonObject;
  orden: number;
}
export interface ScoringRubric {
  rubrica_id: string;
  descripcion: string;
  criterios: Criterion[];
}
export interface Evaluation {
  idea_id: Idea["id"];
  criterio_id: string;
  nota: 0 | 1 | 2;
  evidencia: Exclude<JsonValue, null>;
}
export interface Correction {
  posicion: number;
  cambio: string | null;
  fact_ids: string[];
  resultado: string;
}
export interface ExecutionTraceRecord {
  invocacion_id: string;
  invocacion_anterior_id: string | null;
  reutiliza_invocacion_id: string | null;
  execution_id: string;
  iteration: RequestEnvelope["iteration"];
  business_profile_id: string;
  solicitud_original: string;
  input_recibido: RequestEnvelope;
  rubrica_id: string | null;
  started_at: string;
  finished_at: string | null;
  estado: "en_proceso" | ResponseEnvelope["status"];
  fuentes_consultadas: DataSource[];
  output_generado: ResponseEnvelope | null;
  evaluaciones: Evaluation[];
  correcciones: Correction[];
}

// El trabajo conserva el orden de los arrays. El orden de claves y la hora del
// transporte no identifican una revisión.
export function inputHash({ sent_at: _sentAt, ...work }: RequestEnvelope): string {
  const json = JSON.stringify(work, (_key, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
  return createHash("sha256").update(json).digest("hex");
}

export function contractTime(instant: Date): string {
  return new Date(instant.getTime() - 4 * 3_600_000).toISOString().replace("Z", "-04:00");
}

function calendarDay(value: string): string {
  const day = value.slice(0, 10);
  const midnight = new Date(day + "T00:00:00Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(+midnight) ||
      midnight.toISOString().slice(0, 10) !== day) throw new Error("Fecha inválida: " + value);
  if (day === value) return day;
  const instant = new Date(value);
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
      !Number.isFinite(+instant)) throw new Error("Se requiere una fecha ISO con zona: " + value);
  return contractTime(instant).slice(0, 10);
}

export function filterValidFacts(facts: ContextFact[], referenceDateIso: string):
    { valid: ContextFact[]; expired: ContextFact[] } {
  const day = calendarDay(referenceDateIso);
  const valid: Fact[] = [];
  const expired: Fact[] = [];
  for (const fact of facts) {
    const { desde, hasta } = fact.vigencia;
    const starts = desde === null ? null : calendarDay(desde);
    const ends = hasta === null ? null : calendarDay(hasta);
    if (starts !== null && ends !== null && starts > ends) throw new Error("Vigencia invertida: " + fact.id);
    ((starts === null || starts <= day) && (ends === null || day <= ends) ? valid : expired).push(fact);
  }
  return { valid, expired };
}

export function scoreIdea(criteria: Criterion[], grades: Evaluation[]): number {
  if (criteria.length !== grades.length) throw new Error("Se requiere una nota por criterio");
  const byCriterion = new Map(grades.map(grade => [grade.criterio_id, grade]));
  return criteria.reduce((sum, criterion) => {
    const grade = byCriterion.get(criterion.criterio_id);
    if (!grade || ![0, 1, 2].includes(grade.nota) || grade.evidencia == null) {
      throw new Error("Nota o evidencia inválida: " + criterion.criterio_id);
    }
    return sum + (grade.nota / 2) * criterion.peso;
  }, 0);
}

// El evaluador de negocio interpreta la evidencia verificada con los parámetros
// publicados de cada regla. Persistencia conserva las notas y recalcula el total.
export function evaluateIdea(rubric: ScoringRubric, ideaId: Idea["id"],
    applyRule: (ruleId: string, parameters: JsonObject) => Pick<Evaluation, "nota" | "evidencia">) {
  const evaluaciones = rubric.criterios.map(c => ({
    idea_id: ideaId, criterio_id: c.criterio_id, ...applyRule(c.regla_id, c.parametros),
  }));
  return { evaluaciones, puntaje: scoreIdea(rubric.criterios, evaluaciones) };
}

export function verifyScores(response: Extract<ResponseEnvelope, { status: "completed" }>,
    rubric: ScoringRubric, grades: Evaluation[]): void {
  const { ideas, idea_seleccionada } = response.output;
  if (new Set(ideas.map(idea => idea.id)).size !== 3 || grades.length !== ideas.length * rubric.criterios.length) {
    throw new Error("Se requieren tres ideas distintas con todas sus evaluaciones");
  }
  const ranks = ideas.map(idea => {
    const notes = grades.filter(row => row.idea_id === idea.id);
    const score = scoreIdea(rubric.criterios, notes);
    if (score !== idea.puntaje) throw new Error("Puntaje incompatible con la rúbrica: " + idea.id);
    const note = (id: string) => notes.find(row => row.criterio_id === id)!.nota;
    return { idea, score, objetivo: note("objetivo_comercial"), audiencia: note("audiencia") };
  });
  ranks.sort((a, b) => b.score - a.score || b.objetivo - a.objetivo ||
    b.audiencia - a.audiencia || a.idea.id.localeCompare(b.idea.id));
  if (!isDeepStrictEqual(idea_seleccionada, ranks[0]!.idea)) throw new Error("Ganadora incompatible con la rúbrica");
}
