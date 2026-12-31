import type access from "../shared/access.json";
import type en from "./locales/en.json";
type Channel = keyof typeof access.channels;
type Message = `connection.${keyof typeof en.connection}` | `gateway.${keyof typeof en.gateway}`;

export interface GuideExample {
  label: string;
  hint: string;
  code: string;
  language: string;
  address?: string;
  endpoint?: string;
  method?: "POST" | "GET";
}
export interface ConnectionGuide {
  name: string;
  address: string;
  addressLabel: string;
  source: boolean;
  setup: string;
  localWarning?: string;
  steps: string[];
  troubleLabel: string;
  troubleshooting: string[];
  verify: string;
  examples: GuideExample[];
}
export function connectionAddress(
  definition: (typeof access.channels)[Channel],
  root: string,
): string;
export function connectionGuide(
  channel: Channel,
  root: string,
  config: typeof access,
  translate: (key: Message, values: Record<string, string>) => string,
): ConnectionGuide | undefined;
export function guideText(
  guide: ConnectionGuide,
  example: GuideExample,
  clientSource: string,
): string;
