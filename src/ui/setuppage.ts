import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { embeddableBaseUrl, InstallScriptError } from "./installscripts.js";

/**
 * The setup page (`GET /setup`, and the static copy in `site/`): one template,
 * `ui/setup.html`, with two placeholders.
 *
 *   __ROTA_URL__   in `<meta name="rota-url">`: the server's own base URL, or empty
 *                  for the static copy (the page then asks for it)
 *   __CSP__        in the CSP `<meta>`: computed here, `script-src` is the sha256
 *                  of the one inline script, so editing the script needs no
 *                  hand-updated hash
 *
 * The URL goes through `embeddableBaseUrl` (the install scripts' rule: no quotes,
 * `<`, `>`, `&` or spaces can pass) and is HTML-escaped on top, and it never comes
 * from the Host header. The page script writes it with `textContent` only.
 */

export const SETUP_URL_PLACEHOLDER = "__ROTA_URL__";
const CSP_PLACEHOLDER = "__CSP__";
const INLINE_SCRIPT = /<script>([\s\S]*?)<\/script>/g;

export class SetupPageError extends Error {
  override readonly name = "SetupPageError";
}

export interface RenderedSetupPage {
  html: string;
  /** For the response header; adds what a `<meta>` CSP cannot carry (`frame-ancestors`). */
  headerCsp: string;
}

export interface SetupPage {
  /** `baseUrl` undefined: the static copy, with no server URL in it. */
  render(baseUrl: string | undefined): RenderedSetupPage;
}

const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function metaCsp(scriptHash: string): string {
  return ["default-src 'none'", "style-src 'unsafe-inline'", `script-src 'sha256-${scriptHash}'`, "img-src data:", "base-uri 'none'", "form-action 'none'"].join("; ");
}

/** Validates the template and precomputes its CSP; throws SetupPageError. */
export function setupPageFrom(template: string): SetupPage {
  const scripts = [...template.matchAll(INLINE_SCRIPT)];
  if (scripts.length !== 1) throw new SetupPageError(`setup.html must have exactly one inline <script>, found ${scripts.length}`);
  const script = scripts[0]![1]!;
  if (script.includes(SETUP_URL_PLACEHOLDER) || script.includes(CSP_PLACEHOLDER)) throw new SetupPageError("setup.html: placeholders belong in the <meta> tags, not in the script (its hash would change)");
  for (const ph of [SETUP_URL_PLACEHOLDER, CSP_PLACEHOLDER]) {
    if (template.split(ph).length !== 2) throw new SetupPageError(`setup.html must contain ${ph} exactly once`);
  }
  const hash = createHash("sha256").update(script, "utf8").digest("base64");
  const csp = metaCsp(hash);
  const withCsp = template.replace(CSP_PLACEHOLDER, () => csp);
  return {
    render(baseUrl) {
      let url = "";
      if (baseUrl !== undefined) {
        try {
          url = embeddableBaseUrl(baseUrl);
        } catch (err) {
          if (err instanceof InstallScriptError) throw new SetupPageError(err.message.replace("install script", "setup page"));
          throw err;
        }
      }
      return { html: withCsp.replace(SETUP_URL_PLACEHOLDER, () => escapeHtml(url)), headerCsp: `${csp}; frame-ancestors 'none'` };
    },
  };
}

/** Reads `ui/setup.html` once. */
export function loadSetupPage(path: string): SetupPage {
  let template: string;
  try {
    template = readFileSync(path, "utf8");
  } catch (err) {
    throw new SetupPageError(`cannot read ${path}: ${(err as NodeJS.ErrnoException).code ?? String(err)}`);
  }
  return setupPageFrom(template);
}
