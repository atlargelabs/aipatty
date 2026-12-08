import { readFileSync } from "node:fs";
import { pageHeaders } from "../http.ts";

export const brandStylePath = "/web/brand.css";
export const brandAssets: ReadonlyMap<string, { body: Buffer; type: string }> = new Map([
  [brandStylePath, { body: readFileSync(new URL("./brand.css", import.meta.url)), type: "text/css; charset=utf-8" }],
  ...(["SourceCodePro-Regular.ttf", "SourceCodePro-Semibold.ttf"] as const).map(name => [
    `/web/fonts/${name}`, { body: readFileSync(new URL(`./fonts/${name}`, import.meta.url)), type: "font/ttf" },
  ] as const),
]);

export const brandFontPaths = [...brandAssets].filter(([, asset]) => asset.type === "font/ttf").map(([path]) => path);

// Trusted UI uses same-origin assets; published Pages have their own, path-scoped policy.
export const brandHeaders = {
  ...pageHeaders,
  "Content-Security-Policy": `${pageHeaders["Content-Security-Policy"]}; font-src 'self'`,
};
