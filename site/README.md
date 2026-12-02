# site

The static copy of the setup page: `index.html`, generated from `ui/setup.html`, the same template
the trace server serves at `GET /setup` (there with its own address filled in). Do not edit
`index.html` by hand:

```sh
npm run build:plugin              # or, after `npm run build`: node scripts/build-site.mjs
node scripts/build-site.mjs --check   # exit 1 when index.html is stale (a test checks this too)
```

The page walks through four steps: install the `rota` CLI, `rota setup` for the coding agents,
`rota trace login` for the key (the secret only ever at a hidden prompt), restart and try a prompt.

## Serve

Any static host works, with no build and no external requests (system monospace fonts). Locally:

```sh
npx -y serve site            # http://localhost:3000
```

The static copy has no server address in it. It comes from, in order: a `#url=` fragment (it never
reaches a server), the last one used (`localStorage`), or the input on the page. Example:

```
https://docs.example.com/#url=https://rota.example.com/agenttrace
```

The URL is checked with the rule the install scripts use and written with `textContent` only.

## Content-Security-Policy

Strict, with `script-src` set to the sha256 of the one inline script. The hash is computed when the
page is rendered (`src/ui/setuppage.ts`), so editing the script needs no manual step; just rebuild.
