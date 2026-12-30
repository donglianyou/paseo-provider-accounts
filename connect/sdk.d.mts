export interface Message {
  role: "system" | "developer" | "user" | "assistant";
  content: string;
}
export interface RequestOptions {
  signal?: AbortSignal;
}
export class GatewayRequestError extends Error {
  status: number;
}
export function createGateway(options: { url: string; key: string; timeout?: number }): {
  models(options?: RequestOptions): Promise<string[]>;
  chat(model: string, messages: readonly Message[], options?: RequestOptions): Promise<string>;
  stream(
    model: string,
    messages: readonly Message[],
    options?: RequestOptions,
  ): AsyncGenerator<string, void, void>;
};
