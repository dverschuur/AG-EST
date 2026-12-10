import { randomUUID } from "node:crypto";
import type {
  Brief, ContextPack, ContractError, Fact, Idea, RequestEnvelope, ResponseEnvelope,
} from "../contracts/models.js";
import { validateRequestEnvelope } from "../contracts/validate.js";

type Completed = Extract<ResponseEnvelope, { status: "completed" }>;
type Grade = 0 | 1 | 2;
type Grades = readonly [Grade, Grade, Grade, Grade];
type Draft = { title: string; usesAudienceInterest: boolean };
type Generate = (input: {
  itemName: string;
  audienceInterest: string | undefined;
  findings: RequestEnvelope["input"]["hallazgos"];
  previous: Completed | undefined;
}) => Promise<readonly [Draft, Draft, Draft]>;

export interface InvocationTrace {
  request: RequestEnvelope;
  response: Completed;
  corrections: { position: number; finding: unknown; change: string; fact_ids: Brief["fact_ids"] }[];
}

const weights = [35, 30, 20, 15] as const;
const maxTraces = 16;
export const fixtureDate = "2026-11-11";

export function score([objective, audience, validity, differentiation]: Grades): number {
  return (weights[0] * objective + weights[1] * audience +
    weights[2] * validity + weights[3] * differentiation) / 2;
}

const generateFixtureDrafts: Generate = async ({ itemName, audienceInterest, findings }) => {
  const revised = findings.length > 0;
  return [
    { title: `Pregunta para presentar ${itemName}`, usesAudienceInterest: !revised && !!audienceInterest },
    {
      title: revised && audienceInterest
        ? `Ficha visual de ${itemName} con foco en ${audienceInterest}`
        : `Ficha visual de ${itemName}`,
      usesAudienceInterest: revised && !!audienceInterest,
    },
    { title: `Invitación a consultar sobre ${itemName}`, usesAudienceInterest: false },
  ];
};

function admissibleFacts(pack: ContextPack, from: string, through: string): Fact[] {
  const excluded = new Set(pack.restricciones.no_vigentes?.map(({ ref }) => ref));
  return pack.facts.filter(({ fuente, vigencia }) =>
    !excluded.has(fuente.ref) && vigencia.desde !== null && vigencia.hasta !== null &&
    vigencia.desde <= from && vigencia.hasta >= through);
}

function availability(pack: ContextPack, facts: Fact[]): Fact | undefined {
  for (const item of pack.items_foco) {
    const fact = facts.find((entry) =>
      item.fact_ids.includes(entry.id) && entry.fuente.ref === item.item_id &&
      entry.tipo === "disponibilidad" && entry.valor === true);
    if (fact && item.disponible) return fact;
  }
}

function promotion(pack: ContextPack, facts: Fact[], item: Fact, from: string, through: string) {
  return pack.promociones_vigentes.find((promo) => {
    const target = pack.items_foco.find(({ item_id }) => item_id === item.fuente.ref);
    const applies = Array.isArray(promo.aplica_a) && (
      promo.aplica_a.includes(`item:${target?.item_id}`) ||
      promo.aplica_a.includes(`subcategoria:${target?.subcategoria}`)
    );
    return applies && promo.vigente_desde <= from && promo.vigente_hasta >= through &&
      promo.fact_ids.length > 0 &&
      promo.fact_ids.every((id) => facts.some(({ id: knownId, fuente }) =>
        knownId === id && fuente.ref === promo.promo_id));
  });
}

// Simulación de A2 para las piezas y correcciones de los fixtures.
export function createStrategyMock({
  date = fixtureDate, generate = generateFixtureDrafts,
}: { date?: string; generate?: Generate } = {}) {
  const traces: InvocationTrace[] = [];

  async function invoke(value: unknown): Promise<ResponseEnvelope> {
    const receivedId = value && typeof value === "object" && "execution_id" in value
      ? value.execution_id : undefined;
    const base = {
      contract_version: "1.0", agent_id: "AG-EST",
      execution_id: typeof receivedId === "string" && receivedId.trim()
        ? receivedId : `EST-INVALID-${randomUUID()}`,
      started_at: `${date}T14:35:00-04:00`, finished_at: `${date}T14:35:01-04:00`,
    } as const;
    const envelope = { ...base, warnings: [], data_sources: [] };
    const fail = (code: ContractError["code"], message: string, retryable = false): ResponseEnvelope =>
      ({ ...envelope, status: "failed", output: null, error: { code, message, retryable } });
    const ask = (question: string): ResponseEnvelope =>
      ({ ...envelope, status: "needs_info", output: { missing_info: [question] }, error: null });

    if (!validateRequestEnvelope(value)) {
      const first = validateRequestEnvelope.errors?.[0];
      return fail("INVALID_INPUT", first ? `${first.instancePath || "/"} ${first.message}` : "Sobre inválido.");
    }

    const { user_request, input: { context_pack: pack, hallazgos } } = value;
    if (pack.business_profile_id && pack.business_profile_id !== value.business_profile_id) {
      return fail("INVALID_INPUT", "El perfil del contexto debe coincidir con el sobre.");
    }
    if (!user_request.trim() || /^haz un post[.!]?$/iu.test(user_request.trim())) {
      return ask("¿Qué tema o producto debe presentar la pieza y con qué objetivo?");
    }
    const asksPromotion = /\bpromoci[oó]n\b/iu.test(user_request);
    const gap = pack.gaps.find(({ bloqueante, campo }) => bloqueante &&
      (campo !== "promociones_vigentes" || asksPromotion));
    if (gap) return ask(`¿Puedes completar la evidencia del perfil? ${gap.detalle}`);

    const window = pack.interpretacion_solicitud?.ventana;
    const from = window && typeof window === "object" && !Array.isArray(window) &&
      typeof window.desde === "string" && window.desde < date ? window.desde : date;
    const through = window && typeof window === "object" && !Array.isArray(window) &&
      typeof window.hasta === "string" && window.hasta > date ? window.hasta : date;
    const facts = admissibleFacts(pack, from, through);
    const item = availability(pack, facts);
    if (!item) return ask("¿Qué producto o servicio tiene disponibilidad confirmada para la publicación?");
    const promo = asksPromotion ? promotion(pack, facts, item, from, through) : undefined;
    if (asksPromotion && !promo && !/si (está|sigue) vigente/iu.test(user_request)) {
      return ask("¿Qué promoción vigente y aplicable podemos sustentar para la publicación?");
    }
    const objective = pack.objetivos.find(({ fact_ids }) =>
      fact_ids?.some((id) => facts.some((fact) => fact.id === id)));
    const objectiveFact = facts.find(({ id }) => objective?.fact_ids?.includes(id));
    const audience = pack.audiencia[0];
    const audienceName = audience?.nombre;
    if (!objective || !objectiveFact || !audienceName || !pack.tono) {
      return ask("¿Qué objetivo, segmento y tono debemos usar para esta pieza?");
    }

    const previous = value.iteration > 1 ? traces.slice().reverse().find(({ request }) =>
      request.execution_id === value.execution_id && request.business_profile_id === value.business_profile_id &&
      request.iteration < value.iteration)?.response : undefined;
    if (value.iteration > 1 && !previous) {
      return fail("DATA_NOT_FOUND", "Falta la estrategia previa para procesar los hallazgos.");
    }

    const product = pack.items_foco.find(({ item_id }) => item_id === item.fuente.ref);
    let drafts: Awaited<ReturnType<Generate>>;
    try {
      drafts = await generate({
        itemName: product?.nombre ?? item.fuente.ref,
        audienceInterest: audience?.intereses?.[0], findings: hallazgos, previous,
      });
    } catch (error) {
      return error instanceof Error && error.name === "TimeoutError"
        ? fail("TIMEOUT", "El modelo superó el plazo de generación.", true)
        : fail("LLM_ERROR", "El proveedor del modelo no completó la generación.", true);
    }

    const publicIds: Brief["fact_ids"] = [item.id, ...(promo?.fact_ids ?? [])];
    const makeIdea = (draft: Draft, id: Idea["id"]): Idea => ({
      id, titulo: draft.title, objetivo: objective.texto, audiencia: audienceName,
      formato: "4:5", puntaje: score([objective.prioridad === 1 ? 2 : 1, draft.usesAudienceInterest ? 2 : 1, 2, 2]),
      fact_ids: [objectiveFact.id, ...publicIds],
    });
    const ideas: [Idea, Idea, Idea] = [
      makeIdea(drafts[0], "I1"), makeIdea(drafts[1], "I2"), makeIdea(drafts[2], "I3"),
    ];
    const winner = ideas.reduce((best, idea) => idea.puntaje > best.puntaje ? idea : best);
    const mandatory = pack.tono.palabras_obligatorias;
    const brand = Array.isArray(mandatory) && typeof mandatory[0] === "string"
      ? mandatory[0] : pack.empresa.nombre;
    const intro = previous ? `${winner.titulo}. ` : "";
    const offer = promo ? ` ${promo.descripcion} ${promo.condiciones ?? ""}`.trimEnd() : "";
    const response: Completed = {
      ...envelope, status: "completed", error: null,
      warnings: pack.gaps.map(({ detalle }) => detalle),
      data_sources: [
        { source: "ag_est.rubrica", ref: "EST-R1", fact_ids: [] },
        ...facts.filter(({ id }) => winner.fact_ids.includes(id)).map(({ id, fuente }) =>
          ({ source: `perfil_negocio.${fuente.tabla}`, ref: fuente.ref, fact_ids: [id] })),
        { source: "context_pack.audiencia", ref: audience?.audiencia_id ?? audienceName, fact_ids: [] },
        { source: "context_pack.tono", ref: value.business_profile_id, fact_ids: [] },
        { source: "context_pack.restricciones", ref: value.business_profile_id, fact_ids: [] },
        { source: "context_pack.gaps", ref: value.business_profile_id, fact_ids: [] },
      ],
      output: {
        ideas, idea_seleccionada: winner,
        justificacion_estrategica: `${winner.titulo} para ${audienceName}. Evidencia: ${winner.fact_ids.join(", ")}.`,
        brief: {
          tipo_pieza: "imagen_unica", formato: winner.formato, mensaje_clave: `${brand}: ${intro}${item.texto}${offer}`,
          cta: product?.tipo === "servicio" ? "Consulte por el servicio." : "Consulta por el producto.",
          tono: pack.tono, restricciones: pack.restricciones, fact_ids: publicIds,
        },
      },
    };
    traces.push({
      request: value, response, corrections: hallazgos.map((finding, position) =>
        ({ position, finding, change: winner.titulo, fact_ids: publicIds })),
    });
    if (traces.length > maxTraces) traces.shift();
    return response;
  }

  return { invoke, traces };
}
