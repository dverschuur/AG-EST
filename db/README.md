# Persistencia de AG-EST

Configurar `DATABASE_URL` y aplicar `schema.sql` y `seed_criteria.sql` a una base vacía. Desde la raíz, `npm run build` compila el repositorio junto con la API y el núcleo en `dist/`.

## Ciclo de una invocación

1. La API valida la entrada. Para un sobre válido, llama a `executeStrategist(request, deps)` con las dependencias de PostgreSQL.
2. `beginExecution` registra la recepción y reserva el turno en una transacción corta. Un reenvío idéntico espera al dueño y puede reutilizar el resultado confirmado después de comprobar la vigencia. El núcleo recupera la última propuesta completada del mismo perfil y ejecución para una corrección.
3. El núcleo lee la versión de la rúbrica fijada en la reserva. Libera la conexión antes de llamar al proveedor del modelo y calcula las cuatro notas de cada idea en código.
4. `saveExecutionTrace` valida la reserva y confirma las ideas, evaluaciones, usos de hechos, correcciones y sobre en una sola transacción. La API entrega el resultado después del commit. La consulta de hechos autorizados para AG-BOR filtra por la idea seleccionada y por `uso='publicable'`.

`getExecutionHistory(executionId)` devuelve las recepciones ordenadas por iteración e inicio. Cada reenvío confirmado enlaza al intento original mediante `reutiliza_invocacion_id`. Las horas del registro corresponden a esa recepción y el sobre conserva las horas de la generación original.

## Comprobación con PostgreSQL 18

Con `DATABASE_URL` apuntando a una base de pruebas con la semilla cargada, ejecutar `node db/check-seed.mjs` después de compilar. El script crea una ejecución `DB-CHECK-<uuid>` y deja sus filas disponibles para inspección. Verifica las ocho tablas, los límites de vigencia, la selección, la reutilización, la reversión de una corrección incompleta y el relevo de una reserva vencida.
