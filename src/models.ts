import {
  contentText, createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, getModelType,
  type AnyModel, type Api, type Model, type Models, type OAuthCredential, type Provider,
} from "@earendil-works/pi-ai";
import { getBuiltinModelDataGeneratedAt } from "@earendil-works/pi-ai/providers/all";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { readFile } from "node:fs/promises";
import type { Config } from "./config.ts";
import { FileCredentialStore } from "./credentials.ts";

export const CHATGPT_RESPONSES_BASE_URL = "https://api.openai.com/v1";
const CHATGPT_TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
const CHATGPT_DIRECT_SCOPE = "chatgpt.tokens.use.direct";
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Accept a cached chat model only if it belongs to `provider` and uses an API the provider already serves. */
function isChatModel(value: unknown, provider: string, apis: ReadonlySet<string>): value is Model<Api> {
  return record(value) && (value.type === undefined || value.type === "chat")
    && value.provider === provider && typeof value.api === "string" && apis.has(value.api)
    && typeof value.id === "string" && value.id.length > 0 && typeof value.name === "string"
    && typeof value.baseUrl === "string" && URL.canParse(value.baseUrl)
    && typeof value.reasoning === "boolean"
    && Array.isArray(value.input) && value.input.every(input => input === "text" || input === "image")
    && typeof value.contextWindow === "number" && value.contextWindow > 0
    && typeof value.maxTokens === "number" && value.maxTokens > 0
    && record(value.cost)
    && ["input", "output", "cacheRead", "cacheWrite"].every(key => {
      const rate = (value.cost as Record<string, unknown>)[key];
      return typeof rate === "number" && Number.isFinite(rate) && rate >= 0;
    });
}

/**
 * The pi CLI's cached catalog, or an empty one when it is missing or unreadable. The CLI owns the file. Only a missing
 * file is silent: any other failure can leave the default model unavailable, so it is logged.
 */
async function readCatalog(path: string): Promise<Record<string, unknown>> {
  try {
    const cache: unknown = JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
    if (record(cache)) return cache;
    console.error(`Ignoring model catalog ${path}: expected a JSON object`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(`Ignoring model catalog ${path}: ${error instanceof Error ? error.message : error}`);
    }
  }
  return {};
}

/** The cached chat models of one provider, if the cache is newer than the bundled catalog. */
function cachedModels(catalog: Record<string, unknown>, base: Provider): Model<Api>[] {
  const entry = catalog[base.id];
  const bundledAt = getBuiltinModelDataGeneratedAt();
  const newer = record(entry) && (bundledAt === undefined
    || (typeof entry.lastModified === "number" && entry.lastModified > bundledAt));
  if (!newer || !Array.isArray(entry.models)) return [];
  const apis = new Set<string>(base.getModels().map(model => model.api));
  return entry.models.filter(model => isChatModel(model, base.id, apis));
}

// Equivalent to the CLI's offline withRemoteCatalog restore, without refreshing or consulting auth.
function withOverlay(base: Provider, overlay: readonly Model<Api>[]): Provider {
  function merge<T extends AnyModel>(baseline: readonly T[]): (T | Model<Api>)[] {
    return [...new Map([...baseline, ...overlay].map(model => [`${getModelType(model)}\0${model.id}`, model])).values()];
  }
  return {
    ...base,
    getModels: () => merge(base.getModels()),
    getAllModels: () => merge(base.getAllModels?.() ?? base.getModels()),
  };
}

function demoProvider(): Provider {
  const faux = fauxProvider({ tokensPerSecond: 80, tokenSize: { min: 3, max: 3 } });
  // `call <tool> <json arguments>` makes it call that tool once, then report the result: for demos and tests of tools.
  const respond = () => faux.appendResponses([context => {
    const last = context.messages.at(-1);
    if (last?.role === "toolResult") return fauxAssistantMessage(`Faux tool result: ${contentText(last.content)}`);
    const input = context.messages.findLast(message => message.role === "user");
    const text = input ? contentText(input.content) : "Hello!";
    const call = /^call (\w+) (\{.*\})$/s.exec(text);
    if (call) {
      try {
        return fauxAssistantMessage(fauxToolCall(call[1], JSON.parse(call[2])), { stopReason: "toolUse" });
      } catch {
        return fauxAssistantMessage(`Faux reply: invalid JSON in ${text}`);
      }
    }
    return fauxAssistantMessage(`Faux reply: ${text}`);
  }]);
  return {
    ...faux.provider,
    stream(model, context, options) {
      respond();
      return faux.provider.stream(model, context, options);
    },
    streamSimple(model, context, options) {
      respond();
      return faux.provider.streamSimple(model, context, options);
    },
  };
}

/** Safe to classify without inspecting the token endpoint's response body. */
export class ChatGPTRefreshHttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`ChatGPT OAuth token exchange failed (${status})`);
    this.status = status;
  }
}

export class ChatGPTRefreshTransportError extends Error {
  constructor() { super("Could not reach the pinned ChatGPT OAuth token endpoint"); }
}

// Pi 1.6's ChatGPT refresh follows redirects, which can resend the refresh token on a 307/308. Override only the
// exchange; Pi Models still double-checks expiry under the credential lock and persists the rotated token.
async function refreshChatGPT(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential> {
  const { clientId, refresh } = credential;
  if (!nonempty(clientId) || !nonempty(refresh)) throw new Error("Invalid stored ChatGPT OAuth credential");
  const response = await fetch(CHATGPT_TOKEN_URL, {
    method: "POST", redirect: "error", signal,
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token", client_id: clientId, refresh_token: refresh, resource: CHATGPT_RESPONSES_BASE_URL,
    }),
  }).catch(() => { throw new ChatGPTRefreshTransportError(); });
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new ChatGPTRefreshHttpError(response.status);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  let bytes = 0;
  try {
    for (;;) {
      if (signal.aborted) throw new ChatGPTRefreshTransportError();
      const { done, value } = await reader.read().catch(() => { throw new ChatGPTRefreshTransportError(); });
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_TOKEN_RESPONSE_BYTES) throw new Error("ChatGPT OAuth token response is too large");
      body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  let token: unknown;
  try { token = JSON.parse(body); } catch { throw new Error("Invalid ChatGPT OAuth token response"); }
  if (!record(token) || !nonempty(token.access_token) || !nonempty(token.refresh_token) || !nonempty(token.scope)
    || typeof token.expires_in !== "number" || !Number.isFinite(token.expires_in * 1000) || token.expires_in <= 0) {
    throw new Error("Invalid ChatGPT OAuth token response");
  }
  const scopes = token.scope.trim().split(/\s+/);
  if (!scopes.includes(CHATGPT_DIRECT_SCOPE)) throw new Error("ChatGPT OAuth grant lacks direct Responses access");
  return {
    type: "oauth", access: token.access_token, refresh: token.refresh_token, clientId, scopes,
    expires: Date.now() + token.expires_in * 1000 - 3 * 60 * 1000, // Same expiry margin as Pi.
  };
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Build the local chat catalog. Startup never refreshes a catalog or token over the network. */
export async function openModels(config: Config): Promise<Models> {
  if (config.faux) {
    const models = createModels();
    models.setProvider(demoProvider());
    return models;
  }
  const models = createModels({ credentials: new FileCredentialStore(config.authFile) });
  const catalog = await readCatalog(config.modelsStore);
  const base = openaiProvider();
  // Don't fall back to OPENAI_API_KEY when the subscription login is missing.
  const oauth = base.auth.oauth!;
  models.setProvider({ ...withOverlay(base, cachedModels(catalog, base)), auth: { oauth: { ...oauth, refresh: refreshChatGPT } } });
  return models;
}
