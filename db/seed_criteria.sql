-- Carga atómica. Una segunda ejecución conserva la versión inicial y la rúbrica vigente.
BEGIN;
WITH nueva AS (
    INSERT INTO ag_est.rubrica (rubrica_id, descripcion)
    VALUES ('EST-R1', 'Matriz de alineación estratégica, versión 1')
    ON CONFLICT (rubrica_id) DO NOTHING
    RETURNING rubrica_id
)
INSERT INTO ag_est.criterio (rubrica_id, criterio_id, peso, regla_id, parametros, orden)
SELECT nueva.rubrica_id, c.id, c.peso, c.regla, c.parametros::jsonb, c.orden
FROM nueva CROSS JOIN (VALUES
    ('objetivo_comercial', 35, 'prioridad_objetivo', '{"sin_prioridad":1}', 1),
    ('audiencia', 30, 'ajuste_segmento', '{"campos":["necesidades","intereses"]}', 2),
    ('vigencia', 20, 'cobertura_temporal', '{"extremos_inclusivos":true}', 3),
    ('diferenciacion', 15, 'distancia_editorial', '{"dimensiones":["angulo","composicion"]}', 4)
) AS c(id, peso, regla, parametros, orden);
UPDATE ag_est.rubrica SET activa = true
WHERE rubrica_id = 'EST-R1' AND NOT activa
  AND NOT EXISTS (SELECT FROM ag_est.rubrica WHERE activa);
COMMIT;
