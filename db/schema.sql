-- PostgreSQL. Ejecutar una vez en una base vacía con psql -v ON_ERROR_STOP=1.
BEGIN;
CREATE SCHEMA ag_est;

CREATE TABLE ag_est.rubrica (
    rubrica_id text PRIMARY KEY,
    descripcion text NOT NULL,
    activa boolean NOT NULL DEFAULT false,
    creada_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX rubrica_activa_unica ON ag_est.rubrica (activa) WHERE activa;

CREATE TABLE ag_est.criterio (
    rubrica_id text NOT NULL REFERENCES ag_est.rubrica,
    criterio_id text NOT NULL,
    peso numeric NOT NULL CHECK (peso > 0 AND peso <= 100),
    regla_id text NOT NULL,
    parametros jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(parametros) = 'object'),
    orden integer NOT NULL CHECK (orden > 0),
    PRIMARY KEY (rubrica_id, criterio_id),
    UNIQUE (rubrica_id, orden)
);

CREATE TABLE ag_est.invocacion (
    invocacion_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    execution_id text NOT NULL,
    iteration integer,
    step integer,
    agent_id text NOT NULL DEFAULT 'AG-EST' CHECK (agent_id = 'AG-EST'),
    business_profile_id text,
    solicitud_original text,
    input_recibido jsonb,
    input_hash text CHECK (input_hash ~ '^[0-9a-f]{64}$'),
    profile_version text,
    rubrica_id text REFERENCES ag_est.rubrica,
    prompt_version text,
    modelo text,
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    estado text NOT NULL CHECK (estado IN ('en_proceso', 'completed', 'needs_info', 'failed')),
    fuentes_consultadas jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(fuentes_consultadas) = 'array'),
    output_generado jsonb,
    -- El sobre preservado es la fuente de estas dos proyecciones de auditoría.
    ideas_evaluadas jsonb GENERATED ALWAYS AS (output_generado #> '{output,ideas}') STORED,
    idea_seleccionada jsonb GENERATED ALWAYS AS (output_generado #> '{output,idea_seleccionada}') STORED,
    idea_seleccionada_id text,
    agente_siguiente text,
    invocacion_anterior_id uuid REFERENCES ag_est.invocacion,
    reutiliza_invocacion_id uuid REFERENCES ag_est.invocacion,
    UNIQUE (invocacion_id, rubrica_id),
    UNIQUE (invocacion_id, execution_id, agent_id, iteration),
    CHECK (finished_at IS NULL OR finished_at >= started_at),
    CHECK ((estado = 'en_proceso') = (finished_at IS NULL)),
    CHECK (estado = 'en_proceso' OR
           (output_generado IS NOT NULL AND (output_generado->>'status') IS NOT DISTINCT FROM estado)),
    CHECK (estado <> 'completed' OR
           (jsonb_typeof(ideas_evaluadas) IS NOT DISTINCT FROM 'array'
            AND jsonb_array_length(ideas_evaluadas) = 3
            AND (idea_seleccionada->>'id') IS NOT NULL
            AND (idea_seleccionada_id = idea_seleccionada->>'id' OR reutiliza_invocacion_id IS NOT NULL)
            AND (idea_seleccionada_id IS NOT NULL OR reutiliza_invocacion_id IS NOT NULL)))
);
CREATE INDEX invocacion_historial ON ag_est.invocacion (execution_id, iteration, started_at);

CREATE TABLE ag_est.turno (
    execution_id text NOT NULL,
    agent_id text NOT NULL CHECK (agent_id = 'AG-EST'),
    iteration integer NOT NULL CHECK (iteration BETWEEN 1 AND 3),
    input_hash text NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
    invocacion_id uuid NOT NULL,
    estado text NOT NULL CHECK (estado IN ('en_proceso', 'completed', 'needs_info', 'failed')),
    lease_hasta timestamptz,
    PRIMARY KEY (execution_id, agent_id, iteration),
    FOREIGN KEY (invocacion_id, execution_id, agent_id, iteration)
        REFERENCES ag_est.invocacion (invocacion_id, execution_id, agent_id, iteration),
    CHECK (estado <> 'en_proceso' OR lease_hasta IS NOT NULL)
);

CREATE TABLE ag_est.idea (
    invocacion_id uuid NOT NULL REFERENCES ag_est.invocacion,
    idea_id text NOT NULL CHECK (idea_id IN ('I1','I2','I3')),
    propuesta jsonb NOT NULL CHECK (jsonb_typeof(propuesta) = 'object'),
    puntaje numeric NOT NULL CHECK (puntaje BETWEEN 0 AND 100),
    seleccionada boolean NOT NULL,
    PRIMARY KEY (invocacion_id, idea_id)
);
CREATE UNIQUE INDEX idea_ganadora_unica ON ag_est.idea (invocacion_id) WHERE seleccionada;
ALTER TABLE ag_est.invocacion ADD CONSTRAINT idea_seleccionada_fk
    FOREIGN KEY (invocacion_id, idea_seleccionada_id) REFERENCES ag_est.idea
    DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE ag_est.evaluacion (
    invocacion_id uuid NOT NULL,
    idea_id text NOT NULL,
    rubrica_id text NOT NULL,
    criterio_id text NOT NULL,
    nota smallint NOT NULL CHECK (nota BETWEEN 0 AND 2),
    peso_aplicado numeric NOT NULL CHECK (peso_aplicado > 0 AND peso_aplicado <= 100),
    evidencia jsonb NOT NULL,
    PRIMARY KEY (invocacion_id, idea_id, criterio_id),
    FOREIGN KEY (invocacion_id, idea_id) REFERENCES ag_est.idea,
    FOREIGN KEY (invocacion_id, rubrica_id) REFERENCES ag_est.invocacion (invocacion_id, rubrica_id),
    FOREIGN KEY (rubrica_id, criterio_id) REFERENCES ag_est.criterio
);

CREATE TABLE ag_est.hecho_usado (
    invocacion_id uuid NOT NULL,
    idea_id text NOT NULL,
    fact_id text NOT NULL,
    uso text NOT NULL CHECK (uso IN ('estrategico', 'publicable')),
    fuente jsonb NOT NULL CHECK (jsonb_typeof(fuente) = 'object'),
    vigencia jsonb NOT NULL CHECK (jsonb_typeof(vigencia) = 'object'),
    texto text NOT NULL,
    PRIMARY KEY (invocacion_id, idea_id, fact_id, uso),
    FOREIGN KEY (invocacion_id, idea_id) REFERENCES ag_est.idea
);

CREATE TABLE ag_est.correccion (
    invocacion_id uuid NOT NULL REFERENCES ag_est.invocacion,
    posicion integer NOT NULL CHECK (posicion >= 0),
    hallazgo_original jsonb NOT NULL,
    cambio text,
    fact_ids text[] NOT NULL DEFAULT '{}',
    resultado text NOT NULL,
    PRIMARY KEY (invocacion_id, posicion)
);

-- La integridad de la configuración se comprueba al publicarla. No calcula puntajes.
CREATE FUNCTION ag_est.validar_activacion() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    total numeric;
    presentes text[];
BEGIN
    IF TG_OP = 'UPDATE' AND (NEW.rubrica_id, NEW.descripcion, NEW.creada_at)
       IS DISTINCT FROM (OLD.rubrica_id, OLD.descripcion, OLD.creada_at)
       AND (OLD.activa OR EXISTS (SELECT FROM ag_est.invocacion WHERE rubrica_id = OLD.rubrica_id)) THEN
        RAISE EXCEPTION 'La rúbrica publicada o utilizada requiere una nueva versión';
    END IF;
    IF NEW.activa THEN
        SELECT sum(peso), array_agg(criterio_id ORDER BY criterio_id)
        INTO total, presentes FROM ag_est.criterio WHERE rubrica_id = NEW.rubrica_id;
        IF total IS DISTINCT FROM 100 OR NOT COALESCE(
           presentes @> ARRAY['objetivo_comercial','audiencia','vigencia','diferenciacion'], false) THEN
            RAISE EXCEPTION 'La rúbrica requiere los cuatro criterios obligatorios y un total de 100';
        END IF;
        IF EXISTS (SELECT FROM ag_est.criterio WHERE rubrica_id = NEW.rubrica_id
                   AND regla_id NOT IN ('prioridad_objetivo','ajuste_segmento','cobertura_temporal','distancia_editorial')) THEN
            RAISE EXCEPTION 'La rúbrica contiene una regla sin soporte';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER validar_activacion BEFORE INSERT OR UPDATE ON ag_est.rubrica
    FOR EACH ROW EXECUTE FUNCTION ag_est.validar_activacion();

CREATE FUNCTION ag_est.proteger_criterios() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    version_id text;
    publicada boolean;
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.rubrica_id <> OLD.rubrica_id THEN
        RAISE EXCEPTION 'Crear el criterio en la nueva versión';
    END IF;
    version_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.rubrica_id ELSE NEW.rubrica_id END;
    SELECT activa INTO publicada FROM ag_est.rubrica WHERE rubrica_id = version_id FOR UPDATE;
    IF publicada OR EXISTS (SELECT FROM ag_est.invocacion WHERE rubrica_id = version_id) THEN
        RAISE EXCEPTION 'Los criterios activos o utilizados requieren una nueva versión';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER proteger_criterios BEFORE INSERT OR UPDATE OR DELETE ON ag_est.criterio
    FOR EACH ROW EXECUTE FUNCTION ag_est.proteger_criterios();
COMMIT;
