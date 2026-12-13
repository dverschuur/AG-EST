import { isDeepStrictEqual } from "node:util";
import type { BriefOutput, DataSource, Fact, Idea, JsonObject, RequestEnvelope } from "../contracts/models.js";
import { buildEvidence, covers, nonblank, unique, type Window } from "./evidence.js";
import { LlmError, type ValidationIssue } from "./llm_client.js";
import { scoreIdea, violatesPhrases, type Rubric } from "./scoring.js";
import { angles, callsToAction, compositions, type Candidate, type ModelOutput } from "./strategist_schema.js";
import type { Correction, Previous, TracedIdea } from "./trace.js";

type Evidence = ReturnType<typeof buildEvidence>;
const ideaIds = ["I1", "I2", "I3"] as const;

function invalid(field: string, detail: string, ids?: Omit<ValidationIssue, "field">): never {
  throw new LlmError("LLM_ERROR", `${field}: ${detail}`, true, true, { field, ...ids });
}

function sameSet<T>(actual: T[], expected: T[]): boolean {
  return actual.length === expected.length && new Set(actual).size === actual.length &&
    actual.every(value => expected.includes(value));
}

function refs(ids: string[]): [string, ...string[]] {
  const [first, ...rest] = ids;
  if (!first) invalid("fact_ids", "La idea no tiene evidencia trazable.");
  return [first, ...rest];
}

function sources(facts: Fact[], request: RequestEnvelope, rubric: Rubric): [DataSource, ...DataSource[]] {
  const snapshot = request.input.context_pack.profile_version ?? request.business_profile_id;
  const structural = ["audiencia", "tono", "restricciones", "gaps"].map(field => ({
    source: `context_pack.${field}`, ref: snapshot || request.business_profile_id, fact_ids: []
  }));
  const result = new Map<string, DataSource>();
  for (const fact of facts) {
    const { tabla: source, ref } = fact.fuente;
    const key = JSON.stringify([source, ref]);
    const prior = result.get(key);
    if (prior) prior.fact_ids.push(fact.id);
    else result.set(key, { source, ref, fact_ids: [fact.id] });
  }
  return [{ source: "ag_est.rubrica", ref: rubric.rubrica_id, fact_ids: [] }, ...structural, ...result.values()];
}

function correctionsFor(candidate: Candidate, compared: JsonObject, previous: Previous | null,
  request: RequestEnvelope, publicIds: string[], position: number): Correction[] {
  const findings = request.input.hallazgos;
  const field = `ideas[${position}].correcciones`;
  if (!sameSet(candidate.correcciones.map(entry => entry.posicion), findings.map((_, index) => index))) {
    invalid(field, "Cada hallazgo requiere un registro de corrección por candidato.");
  }
  return candidate.correcciones.map((entry, index) => {
    const original = findings[entry.posicion];
    const actualChanges = previous && entry.campos.every(field => Object.hasOwn(previous.proposal, field) &&
      !isDeepStrictEqual(previous.proposal[field], compared[field]));
    if (original === undefined || !previous || entry.campos.length === 0 || !actualChanges ||
        new Set(entry.campos).size !== entry.campos.length) {
      invalid(`${field}[${index}].campos`, "Una corrección debe identificar un cambio comprobable.");
    }
    const change = entry.campos.map(field =>
      `${field} de ${JSON.stringify(previous.proposal[field])} a ${JSON.stringify(compared[field])}`).join(", ");
    return {
      posicion: entry.posicion, hallazgo_original: original,
      cambio: change, fact_ids: publicIds, resultado: "aplicada"
    };
  });
}

export function assemble(result: ModelOutput, input: {
  request: RequestEnvelope; evidence: Evidence; rubric: Rubric; window: Window;
  topicIndices: number[]; previous: Previous | null;
  format: Candidate["brief"]["formato"] | undefined;
  retainedFactIds: string[] | undefined;
}): {
  output: BriefOutput; dataSources: [DataSource, ...DataSource[]]; ideas: TracedIdea[]; corrections: Correction[];
} {
  const { request, evidence, rubric, window, topicIndices, previous, format, retainedFactIds } = input;
  const { factsById, audiences, objectives, topics } = evidence;
  const { tono, restricciones } = request.input.context_pack;
  if (!tono || result.ideas.length !== 3 || result.missing_info.length > 0 ||
      new Set(result.ideas.map(idea => JSON.stringify([idea.angulo, idea.composicion]))).size !== 3) {
    invalid("ideas", "Se requieren tres candidatos diferenciados por ángulo o composición.");
  }
  const relevant = result.objetivos_pertinentes.map(index =>
    objectives.find(objective => objective.index === index) ??
      invalid("objetivos_pertinentes", "Objetivo pertinente fuera del contexto autorizado."));
  if (new Set(relevant).size !== relevant.length) invalid("objetivos_pertinentes", "Se repite un objetivo pertinente.");
  const evaluated = result.ideas.map((candidate, position) => {
    const path = `ideas[${position}]`;
    const goal = relevant.find(objective => objective.index === candidate.objetivo) ??
      invalid(`${path}.objetivo`, "Usa un índice autorizado incluido en objetivos_pertinentes.");
    const audience = audiences.find(segment => segment.index === candidate.audiencia) ??
      invalid(`${path}.audiencia`, "Usa el índice de un segmento autorizado.");
    const topic = topics[candidate.brief.tema];
    if (!topic || !topicIndices.includes(candidate.brief.tema)) {
      invalid(`${path}.brief.tema`, "Usa el índice de un tema autorizado.");
    }
    if (format && candidate.brief.formato !== format) {
      invalid(`${path}.brief.formato`, `Usa el formato solicitado ${format}.`);
    }
    const focus = candidate.enfoque_audiencia;
    if (focus) {
      const supported = rubric.criterios.some(criterion => criterion.regla_id === "ajuste_segmento" &&
        Array.isArray(criterion.parametros.campos) && criterion.parametros.campos.includes(focus.campo));
      const values = audience[focus.campo as keyof typeof audience];
      if (!supported || !nonblank(focus.valor) || !Array.isArray(values) || !values.includes(focus.valor)) {
        invalid(`${path}.enfoque_audiencia`, "Cita un valor literal del segmento elegido.");
      }
    }
    const wanted = candidate.brief.fact_ids_opcionales;
    const allowed = retainedFactIds ? topic.opcionales.filter(id => retainedFactIds.includes(id)) : topic.opcionales;
    const unexpectedIds = unique(wanted.filter(id => !allowed.includes(id)));
    const duplicateIds = unique(wanted.filter((id, index) => wanted.indexOf(id) < index));
    if (unexpectedIds.length || duplicateIds.length) {
      invalid(`${path}.brief.fact_ids_opcionales`, "Selecciona solo hechos opcionales autorizados del tema, sin repetirlos.",
        { unexpectedIds, duplicateIds });
    }
    const publicIds = retainedFactIds ?? unique([...topic.obligatorios, ...topic.opcionales.filter(id => wanted.includes(id))]);
    const strategicIds = unique([...goal.fact_ids, ...audience.fact_ids]);
    const allIds = unique([...strategicIds, ...publicIds]);
    if (!sameSet(candidate.evaluaciones.map(row => row.criterio_id), rubric.criterios.map(row => row.criterio_id))) {
      invalid(`${path}.evaluaciones`, "Cada criterio exige una sola nota por candidato.");
    }
    const getFact = (id: string) => factsById.get(id) ?? invalid(`${path}.brief.fact_ids`, "La referencia no es admisible.");
    const allFacts = allIds.map(getFact);
    const coversWindow = (inclusive: boolean) => allFacts.every(fact => covers(fact.vigencia, window, inclusive));
    const message = [...publicIds.map(id => getFact(id).texto), ...topic.condiciones].join("\n");
    const cta = callsToAction[candidate.brief.cta];
    if (violatesPhrases(`${message}\n${cta}`, restricciones)) invalid(`${path}.brief`, "La propuesta contradice una restricción de publicación.");
    const score = scoreIdea(rubric, {
      objective: goal, relevant, audience, focus, window, factIds: allIds, coversWindow,
      angle: candidate.angulo, composition: candidate.composicion,
      peers: result.ideas.filter((_, index) => index !== position).map(peer =>
        ({ angle: peer.angulo, composition: peer.composicion }))
    });
    const publicIdea: Idea = {
      id: ideaIds[position]!, titulo: `${angles[candidate.angulo]} · ${topic.nombre}`,
      objetivo: goal.texto, audiencia: audience.label, formato: candidate.brief.formato,
      puntaje: Number(score.decimal), fact_ids: refs(allIds)
    };
    const compared: JsonObject = {
      angulo: candidate.angulo, composicion: candidate.composicion, objetivo: goal.texto,
      audiencia: audience.label, enfoque_audiencia: focus,
      formato: candidate.brief.formato, cta: candidate.brief.cta, evidencia: [...publicIds].sort()
    };
    const corrections = correctionsFor(candidate, compared, previous, request, publicIds, position);
    const brief: BriefOutput["brief"] = {
      tipo_pieza: "imagen_unica", formato: candidate.brief.formato,
      mensaje_clave: message, cta, tono, restricciones, fact_ids: refs(publicIds)
    };
    const proposal: JsonObject = {
      ...compared, tema_ref: topic.ref, propuesta: { ...publicIdea },
      notas_modelo: candidate.evaluaciones, evidencia_por_campo: {
        titulo: { fact_ids: topic.obligatorios },
        objetivo: { fuente: `context_pack.objetivos[${goal.index}]`, fact_ids: goal.fact_ids },
        audiencia: { fuente: `context_pack.audiencia[${audience.index}]`, fact_ids: audience.fact_ids },
        mensaje_clave: { fact_ids: publicIds },
        cta: { fuente: "intención editorial", fact_ids: publicIds },
        formato: { fuente: "selección editorial de formatos v1.0", fact_ids: [] },
        tipo_pieza: { fuente: "brief v1.0", fact_ids: [] },
        tono: { fuente: "context_pack.tono", fact_ids: [] },
        restricciones: { fuente: "context_pack.restricciones", fact_ids: [] }
      },
      correcciones: corrections.map(({ posicion, cambio, fact_ids }) => ({ posicion, cambio, fact_ids }))
    };
    const trace: TracedIdea = {
      idea_id: publicIdea.id, propuesta: proposal, puntaje: score.decimal, seleccionada: false,
      evaluaciones: score.evaluaciones,
      hechos: [
        ...strategicIds.map(id => ({ fact: getFact(id), uso: "estrategico" as const })),
        ...publicIds.map(id => ({ fact: getFact(id), uso: "publicable" as const }))
      ]
    };
    return { publicIdea, trace, brief, score, goal, audience, focus, candidate, allFacts, corrections };
  });

  const note = (item: (typeof evaluated)[number], criterionId: string) =>
    item.trace.evaluaciones.find(row => row.criterio_id === criterionId)!.nota;
  const winner = [...evaluated].sort((a, b) => {
    if (a.score.exact !== b.score.exact) return a.score.exact > b.score.exact ? -1 : 1;
    return note(b, "objetivo_comercial") - note(a, "objetivo_comercial") ||
      note(b, "audiencia") - note(a, "audiencia") || a.publicIdea.id.localeCompare(b.publicIdea.id);
  })[0]!;
  winner.trace.seleccionada = true;
  const justification = [
    `${winner.publicIdea.id} obtuvo ${winner.publicIdea.puntaje}/100 con la rúbrica ${rubric.rubrica_id}.`,
    `Vincula el objetivo «${winner.goal.texto}» [${winner.goal.fact_ids.join(", ")}]`,
    `con el segmento «${winner.audience.label}»${winner.focus ? ` y su enfoque «${winner.focus.valor}»` : ""}.`,
    `Propone ${angles[winner.candidate.angulo].toLowerCase()} y ${compositions[winner.candidate.composicion]}.`,
    `Hechos evaluados [${winner.publicIdea.fact_ids.join(", ")}].`,
    `Evidencia publicable [${winner.brief.fact_ids.join(", ")}].`
  ].join(" ");
  return {
    output: {
      ideas: evaluated.map(item => item.publicIdea) as BriefOutput["ideas"],
      idea_seleccionada: winner.publicIdea, justificacion_estrategica: justification, brief: winner.brief
    },
    dataSources: sources(unique(evaluated.flatMap(item => item.allFacts)), request, rubric),
    ideas: evaluated.map(item => item.trace), corrections: winner.corrections
  };
}
