import type { JsonObject } from "../contracts/models.js";
import { containsPhrase, nonblank, object, type Window } from "./evidence.js";
import type { Evaluation } from "./trace.js";

const requiredCriteria = ["objetivo_comercial", "audiencia", "vigencia", "diferenciacion"];
const rules = ["prioridad_objetivo", "ajuste_segmento", "cobertura_temporal", "distancia_editorial"] as const;
type Rule = (typeof rules)[number];

interface Criterion {
  criterio_id: string;
  peso: string;
  regla_id: Rule;
  parametros: JsonObject;
  orden: number;
}

export interface Rubric {
  rubrica_id: string;
  criterios: Criterion[];
  decimalPlaces: number;
}

const validParams: Record<Rule, (params: JsonObject) => boolean> = {
  prioridad_objetivo: ({ sin_prioridad }) => sin_prioridad === 0 || sin_prioridad === 1 || sin_prioridad === 2,
  ajuste_segmento: ({ campos }) => Array.isArray(campos) && campos.length > 0 && campos.every(nonblank),
  cobertura_temporal: ({ extremos_inclusivos }) => typeof extremos_inclusivos === "boolean",
  distancia_editorial: ({ dimensiones }) => Array.isArray(dimensiones) && dimensiones.length === 2 &&
    dimensiones.includes("angulo") && dimensiones.includes("composicion")
};

function units(weight: string, places: number): bigint {
  const [whole, fraction = ""] = weight.split(".");
  return BigInt(whole + fraction.padEnd(places, "0"));
}

export function parseRubric(raw: unknown): Rubric | undefined {
  if (!object(raw) || !nonblank(raw.rubrica_id) || !Array.isArray(raw.criterios)) return;
  const criteria: Criterion[] = [];
  for (const row of raw.criterios) {
    if (!object(row) || !nonblank(row.criterio_id) || !rules.includes(row.regla_id as Rule) ||
        !object(row.parametros) || typeof row.orden !== "number" || !Number.isInteger(row.orden) || row.orden < 1) return;
    const rule = row.regla_id as Rule;
    const peso = typeof row.peso === "number" || typeof row.peso === "string" ? String(row.peso) : "";
    if (!/^\d+(?:\.\d+)?$/.test(peso) || !validParams[rule](row.parametros as JsonObject)) return;
    criteria.push({
      criterio_id: row.criterio_id, peso, regla_id: rule, parametros: row.parametros as JsonObject, orden: row.orden
    });
  }
  const ids = new Set(criteria.map(criterion => criterion.criterio_id));
  if (ids.size !== criteria.length || requiredCriteria.some((id, index) =>
    !criteria.some(criterion => criterion.criterio_id === id && criterion.regla_id === rules[index])) ||
    new Set(criteria.map(criterion => criterion.orden)).size !== criteria.length) return;
  const decimalPlaces = Math.max(...criteria.map(criterion => criterion.peso.split(".")[1]?.length ?? 0));
  const weights = criteria.map(criterion => units(criterion.peso, decimalPlaces));
  if (weights.some(weight => weight <= 0n) ||
      weights.reduce((sum, weight) => sum + weight, 0n) !== units("100", decimalPlaces)) return;
  return { rubrica_id: raw.rubrica_id, criterios: criteria.sort((a, b) => a.orden - b.orden), decimalPlaces };
}

interface ScoreInput {
  objective: { index: number; prioridad?: number; fact_ids: string[] };
  relevant: { index: number; prioridad?: number }[];
  audience: { index: number; label: string };
  focus: { campo: string; valor: string } | null;
  window: Window;
  factIds: string[];
  coversWindow: (inclusive: boolean) => boolean;
  angle: string;
  composition: string;
  peers: { angle: string; composition: string }[];
}

const evaluators: Record<Rule, (input: ScoreInput, params: JsonObject) => Pick<Evaluation, "nota" | "evidencia">> = {
  prioridad_objetivo: ({ objective, relevant }, params) => {
    const best = Math.min(...relevant.flatMap(goal => goal.prioridad ?? []));
    const nota = objective.prioridad === undefined ? params.sin_prioridad as 0 | 1 | 2
      : objective.prioridad === best ? 2 : 1;
    return { nota, evidencia: {
      posicion: objective.index, prioridad: objective.prioridad ?? null,
      mayor_prioridad: Number.isFinite(best) ? best : null, fact_ids: objective.fact_ids
    } };
  },
  ajuste_segmento: ({ audience, focus }, params) => {
    const matches = focus && (params.campos as string[]).includes(focus.campo);
    return { nota: matches ? 2 : 1, evidencia: {
      posicion: audience.index, segmento: audience.label, enfoque: matches ? focus : null
    } };
  },
  cobertura_temporal: ({ coversWindow, window, factIds }, params) => ({
    nota: coversWindow(params.extremos_inclusivos === true) ? 2 : 1,
    evidencia: { desde: window.desde, hasta: window.hasta, fact_ids: factIds,
      extremos_inclusivos: params.extremos_inclusivos }
  }),
  distancia_editorial: ({ angle, composition, peers }, params) => {
    const comparisons = peers.map(peer =>
      Number(peer.angle !== angle) + Number(peer.composition !== composition));
    return { nota: Math.min(...comparisons) as 0 | 1 | 2,
      evidencia: { angulo: angle, composicion: composition, dimensiones: params.dimensiones, distancias: comparisons } };
  }
};

export function scoreIdea(rubric: Rubric, input: ScoreInput) {
  const evaluaciones = rubric.criterios.map(criterion => ({
    criterio_id: criterion.criterio_id, peso_aplicado: criterion.peso,
    ...evaluators[criterion.regla_id](input, criterion.parametros)
  }));
  // Expresar todos los pesos en la misma escala entera para conservar los empates exactos.
  const exact = evaluaciones.reduce((sum, row) =>
    sum + BigInt(row.nota) * units(row.peso_aplicado, rubric.decimalPlaces), 0n);
  const places = rubric.decimalPlaces + 1;
  const digits = (exact * 5n).toString().padStart(places + 1, "0");
  const decimal = digits.slice(0, -places) + "." + digits.slice(-places);
  return { exact, decimal, evaluaciones };
}

export function violatesPhrases(text: string, restrictions: JsonObject): boolean {
  const phrases = restrictions.afirmaciones_prohibidas;
  return Array.isArray(phrases) && phrases.some(phrase => nonblank(phrase) &&
    containsPhrase(text, phrase.replace(/^\s*(?:no|prohibido)\s+/iu, "").replace(/[.!?]+$/u, "")));
}
