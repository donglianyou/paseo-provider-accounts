import { transport } from "./extension/transport.mjs";
export { GatewayRequestError } from "./extension/transport.mjs";

export function createGateway(options) {
  return transport({ ...options, channel: "sdk" });
}
