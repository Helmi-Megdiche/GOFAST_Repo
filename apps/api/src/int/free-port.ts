import { createServer } from "node:net";

/** For a test that starts a process: a port that the system says is free. One picked by chance may already be in use. */
export const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer()
      .on("error", reject)
      .listen(0, "127.0.0.1", () => {
        const { port } = server.address() as { port: number };
        server.close(() => resolve(port));
      });
  });
