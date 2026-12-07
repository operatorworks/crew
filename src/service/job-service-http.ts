import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

/** A disconnected caller can leave a Root copy or a Docker mutation in flight. */
export function jobServiceHttpServer(handle: (request: IncomingMessage, response: ServerResponse) => Promise<void>,
  closeResources: () => Promise<void> = async () => {}) {
  let closing = false;
  const handlers = new Set<Promise<void>>();
  const resourcesClosed = Promise.withResolvers<void>();
  void resourcesClosed.promise.catch(() => {});
  let stopped: Promise<void> | null = null;
  const server = createServer({ maxHeaderSize: 4096 }, (request, response) => {
    if (closing) {
      request.resume(); response.writeHead(503, { connection: "close" }); response.end(); return;
    }
    const work = (async () => {
      try { await handle(request, response); }
      catch { response.destroy(); }
      finally { if (!response.writableEnded && !response.destroyed) response.destroy(); }
    })();
    handlers.add(work);
    void work.finally(() => handlers.delete(work));
  });
  server.once("close", () => {
    void (async () => {
      try { await Promise.all([...handlers]); await closeResources(); resourcesClosed.resolve(); }
      catch (error) { resourcesClosed.reject(error); }
    })();
  });
  return Object.assign(server, {
    stop() {
      if (stopped) return stopped;
      closing = true;
      const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      const pending = [...handlers];
      stopped = Promise.allSettled([closed, ...pending, resourcesClosed.promise]).then(results => {
        for (const result of results) if (result.status === "rejected") throw result.reason;
      });
      return stopped;
    },
  });
}
