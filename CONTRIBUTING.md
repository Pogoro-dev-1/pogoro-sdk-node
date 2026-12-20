# Contributing

Issues and pull requests are welcome. For a security problem, follow
[SECURITY.md](SECURITY.md) instead of opening an issue.

## Set up

```sh
git clone https://github.com/Pogoro-dev-1/pogoro-sdk-node.git
cd pogoro-sdk-node
npm ci
```

## Before a pull request

```sh
npm test                        # Node 18 or newer
npm run test:types              # tsc --strict on test/types
node scripts/build.mjs --check  # generated files are up to date
npm run test:bun                # if you have Bun
npm run test:deno               # if you have Deno
```

- After changing `src/`, run `npm run build` and commit the regenerated
  `dist/cjs/` and `src/data.js`.
- Add a test for every fix or feature. Tests talk only to loopback servers or
  stubbed `fetch`, never to a real Pogoro server.
- Keep the core (`src/index.js` and what it imports) free of `node:` imports, so
  it loads in edge runtimes. Node built-ins come through `src/platform.js`.
- No runtime dependencies.
- Change behaviour in a backward-compatible way. Add a CHANGELOG entry under a
  new version.

## Shared files

Some files are shared with the Python and Rust SDKs and must stay byte for byte
the same: `src/accel_shim.b64`, `src/cuda_libs.json`, everything in
`test/shared/`, and `test/fixtures/`. Change them in the Python SDK first, then
copy them here; tests check the copies.

## License

By contributing you agree that your contribution is licensed under the Apache
License 2.0 (see [LICENSE](LICENSE)).
