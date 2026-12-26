import { randomUUID } from "node:crypto";
import type { PluginServerPaseoApi, PluginSessionSearchHit } from "@getpaseo/plugin/server";
import type { PluginWorkerChannel } from "./plugin-process.js";
import type { PluginProcessRequest } from "./plugin-process-protocol.js";

type Reply = Extract<PluginProcessRequest, { type: "sessions.result" | "sessions.error" }>;

/** Each worker owns its pending calls, including when several workers share one process. */
export function createSessionSearch(channel: Pick<PluginWorkerChannel, "send">) {
  const pending = new Map<
    string,
    { resolve: (hits: PluginSessionSearchHit[]) => void; reject: (error: Error) => void }
  >();
  let closed = false;
  const sessions: PluginServerPaseoApi["sessions"] = {
    async search(input) {
      if (closed) throw new Error("Plugin is stopping");
      const requestId = randomUUID();
      const timer = setTimeout(() => {
        pending.get(requestId)?.reject(new Error("Session search timed out"));
      }, 30_000).unref();
      try {
        return await new Promise<PluginSessionSearchHit[]>((resolve, reject) => {
          pending.set(requestId, { resolve, reject });
          channel.send({ type: "sessions.search", requestId, input }, (error) => {
            if (error) reject(error);
          });
        });
      } finally {
        clearTimeout(timer);
        pending.delete(requestId);
      }
    },
  };
  return {
    sessions,
    receive(message: Reply) {
      const call = pending.get(message.requestId);
      if (message.type === "sessions.result") call?.resolve(message.result);
      else call?.reject(new Error(message.error));
    },
    close() {
      closed = true;
      for (const call of pending.values()) call.reject(new Error("Plugin is stopping"));
      pending.clear();
    },
  };
}
