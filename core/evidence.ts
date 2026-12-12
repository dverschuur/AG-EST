import type { ContextPack, Fact, JsonValue, RequestEnvelope } from "../contracts/models.js";

export interface Window { desde: string; hasta: string }

interface Topic {
  ref: string;
  nombre: string;
  clase: "item" | "promocion" | "institucional";
  obligatorios: string[];
  opcionales: string[];
  condiciones: string[];
}

export const nonblank = (value: unknown): value is string => typeof value === "string" && /\S/.test(value);
export const unique = <T>(values: T[]): T[] => [...new Set(values)];
const normalize = (value: string): string => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
export const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function containsPhrase(haystack: string, needle: string): boolean {
  const words = (text: string) => " " + normalize(text).replace(/[^\p{L}\p{N}]+/gu, " ").trim() + " ";
  return nonblank(needle) && words(haystack).includes(words(needle));
}

export function isDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function covers(
  range: { desde: string | null; hasta: string | null }, window: Window, inclusive = true
): boolean {
  const { desde, hasta } = range;
  if (desde === null || hasta === null) return false;
  return inclusive ? desde <= window.desde && hasta >= window.hasta : desde < window.desde && hasta > window.hasta;
}

export function filterDatedFacts(facts: Fact[], referenceDateIso: string): { valid: Fact[]; expired: Fact[] } {
  const day = referenceDateIso.slice(0, 10);
  const valid = facts.filter(fact => covers(fact.vigencia, { desde: day, hasta: day }));
  const ids = new Set(valid.map(fact => fact.id));
  return { valid, expired: facts.filter(fact => !ids.has(fact.id)) };
}

export function publicationWindow(request: RequestEnvelope, today: string): Window | undefined {
  const dates = unique(request.user_request.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? []).sort();
  const interpreted = request.input.context_pack.interpretacion_solicitud?.ventana;
  if (interpreted != null && (!object(interpreted) || !isDay(interpreted.desde) ||
      !isDay(interpreted.hasta) || interpreted.hasta < interpreted.desde)) return;
  if (dates.length > 2 || dates.some(day => !isDay(day))) return;
  const bounds = [...dates];
  if (object(interpreted)) bounds.push(interpreted.desde as string, interpreted.hasta as string);
  bounds.sort();
  return { desde: bounds[0] ?? today, hasta: bounds.at(-1) ?? today };
}

export function filterPublicationFacts(pack: ContextPack, facts: Fact[], today: string, window: Window): Fact[] {
  const operativeDay = { desde: today, hasta: today };
  const reference = pack.fecha_referencia ?? today;
  const promotionIds = new Set(pack.promociones_vigentes.flatMap(promo => promo.fact_ids));
  const promotionRefs = new Set(pack.promociones_vigentes.map(promo => promo.promo_id));
  return facts.filter(fact => {
    const { vigencia, tipo, fuente } = fact;
    if (!covers(vigencia, operativeDay)) return false;
    if (promotionIds.has(fact.id) || promotionRefs.has(fuente.ref) || tipo === "descuento" || tipo === "promocion" ||
        fuente.tabla === "promocion" || fuente.tabla === "promocion_alcance") {
      return covers(vigencia, window);
    }
    // Una foto de catálogo acredita el día consultado y no predice inventario ni precios.
    const catalogSnapshot = fuente.tabla === "item_catalogo" && vigencia.desde === vigencia.hasta &&
      (tipo === "precio" || tipo === "disponibilidad");
    return !catalogSnapshot || vigencia.desde === reference;
  });
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(nonblank) : [];
}

function sameValues(left: JsonValue | undefined, right: JsonValue | undefined): boolean {
  const values = strings(left);
  const expected = strings(right);
  return values.length > 0 && values.length === expected.length && values.every(value => expected.includes(value));
}

function scope(fact: Fact, id: string): boolean {
  return fact.fuente.ref === id || fact.fuente.campo?.split(".").includes(id) === true;
}

export function buildEvidence(request: RequestEnvelope, facts: Fact[], window: Window | undefined, today: string) {
  const pack = request.input.context_pack;
  const excluded = new Set(pack.restricciones.no_vigentes?.map(entry => entry.ref));
  const factsById = new Map(facts
    .filter(fact => nonblank(fact.texto) && !excluded.has(fact.id) && !excluded.has(fact.fuente.ref))
    .filter(fact => [fact.business_profile_id, fact.fuente.business_profile_id]
      .every(id => id === undefined || id === request.business_profile_id))
    .map(fact => [fact.id, fact]));
  const objectives = pack.objetivos.flatMap((goal, index) => {
    const known = goal.fact_ids ?? [];
    const matching = [...factsById.values()].filter(fact =>
      (fact.tipo === "objetivo" || fact.fuente.campo?.startsWith("objetivos.") ||
        fact.texto === goal.texto) &&
      (fact.texto.includes(goal.texto) || fact.valor === goal.texto) &&
      (goal.objetivo_id ? scope(fact, goal.objetivo_id) : known.includes(fact.id) || fact.texto === goal.texto));
    if (matching.length === 0) return [];
    return [{ ...goal, index, fact_ids: matching.map(fact => fact.id) }];
  });
  const audiences = pack.audiencia.flatMap((audience, index) => {
    const label = [audience.nombre, audience.audiencia_id, audience.descripcion].find(nonblank);
    if (!label || (audience.audiencia_id && excluded.has(audience.audiencia_id))) return [];
    const fact_ids = strings(audience.fact_ids).filter(id => {
      const fact = factsById.get(id);
      return fact && (audience.audiencia_id ? scope(fact, audience.audiencia_id) : fact.texto === label);
    });
    return [{ ...audience, index, label, fact_ids }];
  });
  const publishable = (fact: Fact) => fact.publicable !== false && fact.tipo !== "objetivo" &&
    fact.fuente.tabla !== "estrategia" && !fact.fuente.campo?.startsWith("objetivos.");
  const linkedFacts = (ids: string[], ref: string) => ids.flatMap(id => {
    const fact = factsById.get(id);
    return fact && fact.fuente.ref === ref && publishable(fact) ? [fact] : [];
  });
  const items: Topic[] = pack.items_foco.flatMap(item => {
    if (item.disponible !== true || excluded.has(item.item_id)) return [];
    const linked = linkedFacts(item.fact_ids, item.item_id);
    const available = linked.find(fact => (fact.tipo === "disponibilidad" || fact.fuente.campo === "disponible") &&
      fact.valor === true);
    if (!available) return [];
    const optional = linked.filter(fact => (fact.tipo === "precio" || fact.fuente.campo === "precio") &&
      typeof item.precio === "number" && fact.valor === item.precio && nonblank(item.moneda) &&
      fact.unidad === item.moneda);
    return [{
      ref: item.item_id, nombre: item.nombre, clase: "item", obligatorios: [available.id],
      opcionales: optional.map(fact => fact.id), condiciones: []
    }];
  });
  const promotions: Topic[] = pack.promociones_vigentes.flatMap(promo => {
    if (excluded.has(promo.promo_id)) return [];
    const linked = linkedFacts(promo.fact_ids, promo.promo_id);
    const range = { desde: promo.vigente_desde, hasta: promo.vigente_hasta };
    if (!window || !covers(range, window) || !covers(range, { desde: today, hasta: today })) return [];
    const dates = linked.find(fact => fact.tipo === "vigencia" && object(fact.valor) &&
      fact.valor.desde === range.desde && fact.valor.hasta === range.hasta);
    const applies = linked.find(fact => fact.tipo === "alcance" && sameValues(fact.valor, promo.aplica_a));
    const terms = promo.valor == null
      ? linked.find(fact => fact.fuente.campo === "descripcion" && fact.texto.includes(promo.descripcion))
      : linked.find(fact => fact.fuente.campo === "valor" && fact.valor === promo.valor);
    const applicable = strings(promo.aplica_a);
    if (!dates || !applies || !terms || applicable.some(ref => excluded.has(ref) ||
        (ref.startsWith("item:") && !items.some(item => item.ref === ref.slice(5))))) return [];
    return [{
      ref: promo.promo_id, nombre: nonblank(promo.nombre) ? promo.nombre : promo.descripcion,
      clase: "promocion", obligatorios: [terms.id, applies.id, dates.id],
      opcionales: [], condiciones: [
        ...(nonblank(promo.condiciones) ? [promo.condiciones] : strings(promo.condiciones)),
        ...strings(promo.canales).map(channel => `Canal: ${channel}.`)
      ]
    }];
  });
  const structuredIds = new Set([
    ...pack.objetivos, ...pack.audiencia, ...pack.items_foco, ...pack.promociones_vigentes
  ].flatMap(entry => strings(entry.fact_ids)));
  const structuredRefs = new Set([...pack.items_foco.map(item => item.item_id),
    ...pack.promociones_vigentes.map(promo => promo.promo_id)]);
  const institutional: Topic[] = [...factsById.values()].filter(fact => publishable(fact) &&
    !structuredIds.has(fact.id) && !structuredRefs.has(fact.fuente.ref) &&
    (fact.tipo === "institucional" || fact.publicable === true))
    .map(fact => ({
      ref: fact.fuente.ref, nombre: fact.texto, clase: "institucional",
      obligatorios: [fact.id], opcionales: [], condiciones: []
    }));
  return { factsById, objectives, audiences, topics: [...items, ...promotions, ...institutional] };
}

export function getFocus(request: RequestEnvelope, topics: Topic[]) {
  const pack: ContextPack = request.input.context_pack;
  const text = request.user_request;
  const names = pack.items_foco.filter(item =>
    containsPhrase(text, item.item_id) || containsPhrase(text, item.nombre)).map(item => item.item_id);
  const explicitlyExcluded = pack.restricciones.no_vigentes?.find(entry =>
    containsPhrase(text, entry.ref) || (nonblank(entry.nombre) && containsPhrase(text, entry.nombre)));
  const mentionsPromotion = pack.promociones_vigentes.filter(promo => containsPhrase(text, promo.promo_id) ||
    (nonblank(promo.nombre) && containsPhrase(text, promo.nombre)));
  // Se usa la interpretación de CTX para identificar menciones parciales del tema.
  const interpretedItems = strings(pack.interpretacion_solicitud?.items);
  const itemRefs = names.length ? names : interpretedItems;
  const requiredKind = mentionsPromotion.length > 0 ? "promocion" : itemRefs.length > 0 ? "item" : undefined;
  const refs = requiredKind === "promocion" ? mentionsPromotion.map(promo => promo.promo_id) : itemRefs;
  if (explicitlyExcluded) {
    return { indices: [], missing: `Hace falta evidencia publicable vigente para ${explicitlyExcluded.ref}.` };
  }
  const indices = topics.flatMap((topic, index) =>
    !requiredKind || (topic.clase === requiredKind && refs.includes(topic.ref)) ? [index] : []);
  if (refs.some(ref => !indices.some(index => topics[index]?.ref === ref))) {
    return { indices: [], missing: "Hace falta evidencia vigente que cubra el tema solicitado y su ventana de publicación." };
  }
  return { indices };
}
