import type { DaemonProtocolCodec } from "./daemon-protocol-codec.js";

let cachedStrictCodec: DaemonProtocolCodec | null = null;
let inFlightStrictCodecLoad: Promise<DaemonProtocolCodec> | null = null;

export function getLoadedStrictProtocolCodec(): DaemonProtocolCodec | null {
  return cachedStrictCodec;
}

export function loadStrictProtocolCodec(): Promise<DaemonProtocolCodec> {
  if (cachedStrictCodec) {
    return Promise.resolve(cachedStrictCodec);
  }
  if (!inFlightStrictCodecLoad) {
    inFlightStrictCodecLoad = import("./daemon-protocol-codec-strict.js").then(
      (module) => {
        cachedStrictCodec = module.strictProtocolCodec;
        inFlightStrictCodecLoad = null;
        return cachedStrictCodec;
      },
      (error: unknown) => {
        inFlightStrictCodecLoad = null;
        throw error;
      },
    );
  }
  return inFlightStrictCodecLoad;
}
