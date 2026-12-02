import { readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeBaseUrl } from "../sdk/remote.js";
const PLACEHOLDER = "__ROTA_URL__";
const CLI_PLACEHOLDER = "__ROTA_CLI__";
/** A content version: lowercase hex, so it is inert in a URL and in both shells. */
const CLI_VERSION = /^[0-9a-f]{8,64}$/;
/**
 * The characters a base URL may contain once embedded. None of them is special
 * inside a single-quoted sh or PowerShell string, so the literal cannot be
 * broken out of. Anything else (quotes, `$`, backticks, spaces) is rejected.
 */
const SAFE_URL = /^https?:\/\/[A-Za-z0-9.\-:[\]]+(?:\/[A-Za-z0-9._~\-/%]*)?$/;
export class InstallScriptError extends Error {
    name = "InstallScriptError";
}
/** Normalizes the base URL and checks it is safe to embed; throws InstallScriptError. */
export function embeddableBaseUrl(raw) {
    let url;
    try {
        url = normalizeBaseUrl(raw);
    }
    catch (err) {
        throw new InstallScriptError(`install script base URL: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!SAFE_URL.test(url))
        throw new InstallScriptError("install script base URL has characters that cannot be embedded safely");
    return url;
}
/**
 * `cliVersion` is the CLI tarball's content version (hex); without one the spec
 * is the bare `<base>/cli.tgz`. Throws InstallScriptError on unsafe input.
 */
export function renderInstallScript(template, baseUrl, cliVersion) {
    const url = embeddableBaseUrl(baseUrl);
    if (cliVersion !== undefined && !CLI_VERSION.test(cliVersion))
        throw new InstallScriptError("install script CLI version must be 8-64 lowercase hex characters");
    const cli = cliVersion === undefined ? `${url}/cli.tgz` : `${url}/cli.tgz?v=${cliVersion}`;
    return template.replaceAll(PLACEHOLDER, url).replaceAll(CLI_PLACEHOLDER, cli);
}
/** Reads both templates once from `<dir>/install.sh` and `<dir>/install.ps1`. */
export function loadInstallScripts(dir) {
    const templates = {
        sh: readFileSync(join(dir, "install.sh"), "utf8"),
        ps1: readFileSync(join(dir, "install.ps1"), "utf8"),
    };
    for (const [shell, text] of Object.entries(templates)) {
        for (const ph of [PLACEHOLDER, CLI_PLACEHOLDER]) {
            if (!text.includes(ph))
                throw new InstallScriptError(`install.${shell} template has no ${ph} placeholder`);
        }
    }
    return { render: (shell, baseUrl, cliVersion) => renderInstallScript(templates[shell], baseUrl, cliVersion) };
}
