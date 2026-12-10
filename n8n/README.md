# Despliegue de AG-EST en Render

El `Dockerfile` de raíz inicia un solo proceso Node en el puerto público de Render. El servicio atiende las tres rutas y ejecuta el núcleo directamente. La ruta real usa PostgreSQL y OpenRouter. El mock usa el contexto del fixture con fecha operativa del 11 de noviembre de 2026.

## Preparar las cuentas

1. En Neon, prepara una base para AG-EST. Si es nueva, aplica `db/schema.sql` y luego `db/seed_criteria.sql` con `psql -v ON_ERROR_STOP=1`. Si el esquema ya existe, comprueba que contenga la rúbrica activa y sus cuatro criterios.
2. En OpenRouter, crea una clave para el servicio y selecciona un modelo que acepte `response_format: json_schema`. Configura `OPENROUTER_API_KEY`, `OPENROUTER_MODEL` y `DATABASE_URL` en Render. Configura también `N8N_ENCRYPTION_KEY`. Puedes generarla con `openssl rand -hex 32`.
3. En el *Web Service* Docker de Render, usa `./Dockerfile` y el contexto de la raíz del repositorio. Si se configuró un *Docker Command*, bórralo para usar el `CMD` de la imagen. Usa `/webhook/ag-est/health` como *Health Check Path* y conserva la configuración de `PORT` de Render.
4. Cuando el servicio aparezca como *Live*, prueba el health y el mock. Luego envía a la ruta real una solicitud sintética con contexto vigente. Comparte con AG-ORQ la URL HTTPS y las tres rutas. El timeout de registro propuesto para invocaciones en caliente es de 45 segundos.

| Método | Ruta |
| --- | --- |
| GET | `/webhook/ag-est/health` |
| POST | `/webhook/ag-est-mock/invoke` |
| POST | `/webhook/ag-est/invoke` |

El mock conserva sus últimas 16 trazas exitosas en memoria. Envía la invocación inicial y la revisión a la misma instancia activa. Las trazas de la ruta real se conservan en Neon.

## Arranque local con Docker

```powershell
docker build -t ag-est .
docker run --rm --env-file .env -p 127.0.0.1:3000:10000 -e PORT=10000 ag-est
```

Para probar el health y el mock basta con definir `N8N_ENCRYPTION_KEY`. Ejecuta la comprobación desde otra terminal.

```powershell
Invoke-RestMethod http://127.0.0.1:3000/webhook/ag-est/health
Invoke-RestMethod -Method Post -ContentType application/json -InFile mocks/request_bp002_clinica.json -Uri http://127.0.0.1:3000/webhook/ag-est-mock/invoke
```

## Memoria del contenedor

n8n carga los tipos de nodo de los workflows y ejecuta sus expresiones en el motor estándar. Los workflows usan Webhook, HTTP Request y Respond to Webhook, así que el contenedor inicia el broker en loopback sin lanzar procesos de ejecución de JavaScript o Python. Si añades un tipo de nodo a un workflow, actualiza `NODES_INCLUDE` en el Dockerfile. Los workflows se importan y publican en cada arranque.

El heap antiguo de V8 se limita a 384 MiB para n8n y a 128 MiB para el adaptador TypeScript. El consumo total incluye memoria nativa, otras áreas del heap y los buffers de red. Comprueba el pico de RAM del servicio en Render durante el arranque, la prueba del mock y la primera invocación real.

`Dockerfile.node` conserva el arranque directo de Node para diagnóstico local. El despliegue de entrega usa el Dockerfile de raíz con n8n.
