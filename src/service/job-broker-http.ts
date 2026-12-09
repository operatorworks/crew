import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export const brokerHttpPolicy = Object.freeze({ ordinary: 32, control: 4 });
type RequestKind = "ordinary" | "control";

/** Socket closure does not end an asynchronous request's ownership. */
export function brokerHttpServer(handle: (request: IncomingMessage, response: ServerResponse,
  classify: (kind: RequestKind) => boolean) => Promise<void>) {
  let ordinary = 0, reserved = 0, closing = false;
  const handlers = new Map<symbol, "classifying" | RequestKind>();
  const drained = Promise.withResolvers<void>();
  let stopped: Promise<void> | null = null;
  const server = createServer({ maxHeaderSize: 4096 }, (request, response) => {
    if (closing || reserved >= brokerHttpPolicy.control) {
      request.resume();
      response.writeHead(429, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
      response.end('{"code":"broker_busy"}');
      return;
    }
    const id = Symbol(); handlers.set(id, "classifying"); reserved++;
    const classify = (next: RequestKind) => {
      if (handlers.get(id) !== "classifying") return false;
      if (next === "ordinary") {
        if (ordinary >= brokerHttpPolicy.ordinary) return false;
        reserved--; ordinary++;
      }
      handlers.set(id, next); return true;
    };
    const replied = new Promise<void>(resolve => {
      const finished = () => { response.off("finish", finished); response.off("close", finished); resolve(); };
      response.once("finish", finished); response.once("close", finished);
    });
    void (async () => {
      try { await handle(request, response, classify); }
      catch { response.destroy(); }
      finally {
        if (!response.writableEnded && !response.destroyed) response.destroy();
        await replied;
        if (handlers.get(id) === "ordinary") ordinary--; else reserved--;
        handlers.delete(id);
        if (closing && !handlers.size) drained.resolve();
      }
    })();
  });
  server.maxConnections = brokerHttpPolicy.ordinary + brokerHttpPolicy.control;
  server.maxRequestsPerSocket = 1; server.requestTimeout = 5000; server.headersTimeout = 5000; server.keepAliveTimeout = 1000;
  return Object.assign(server, {
    stop() {
      if (stopped) return stopped;
      closing = true;
      if (!handlers.size) drained.resolve();
      const socketsClosed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      stopped = Promise.allSettled([socketsClosed, drained.promise]).then(results => {
        for (const result of results) if (result.status === "rejected") throw result.reason;
      });
      return stopped;
    },
  });
}
