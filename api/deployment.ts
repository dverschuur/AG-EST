import { createGateway } from "./gateway.js";
import { createHttpServer } from "./server.js";

const port = Number(process.env.PORT ?? 3000);
const worker = createHttpServer(undefined, { forwarded: true });
worker.listen(3100, "127.0.0.1", () => {
  createGateway().listen(port, "0.0.0.0", () => {
    console.log("AG-EST escuchando en el puerto", port);
  });
});
