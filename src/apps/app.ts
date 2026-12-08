import type { Api, Model, Models } from "@earendil-works/pi-ai";
import type { ToolRegistration as Tool } from "@earendil-works/pi-durable";
import type { IncomingMessage, ServerResponse } from "node:http";

export interface AppChat {
  /** The attached branch's saved model, or the root's selection for a direct app visit. */
  model(branch: string | null): Promise<Model<Api> | undefined>;
  /** A standalone call, with host credentials but without a durable conversation. */
  stream: Models["streamSimple"];
}

/** A reviewed, in-process module. The host owns the namespace and attachment. */
export interface ConnectedApp {
  /** Lower-case letters and digits. */
  id: string;
  title: string;
  instructions: string;
  /** Called once at startup. If it throws, it must not leave anything open. */
  open(context: { dataDir: string; chat: AppChat }): OpenApp;
}

export interface OpenApp {
  /** Each name starts `<id>_`. */
  tools: Tool[];
  /** `path` is the pathname after `/apps/<id>`, starting with `/`. */
  handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<void>;
  /** Browser module exporting `steps: Step[]`, served with its types removed. */
  web?: URL;
  close(): void;
}

export const appIdSource = "[a-z0-9]+";
export const appId = new RegExp(`^${appIdSource}$`);
