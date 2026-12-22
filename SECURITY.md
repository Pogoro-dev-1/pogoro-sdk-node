# Security

## Reporting a vulnerability

Email **support@pogoro.net** with "security" in the subject. Please do not
open a public issue for a vulnerability. Include the SDK version, the runtime
(Node, Bun, Deno or edge) and the steps to reproduce. Pogoro's security policy,
including how reports are handled, is at https://pogoro.net/legal/security.

## Scope

This repository is the `pogoro` npm package: the client code that runs in your
process. These are in scope:

- leaking your API key, or sending it anywhere other than the server you set
- following a redirect, or sending data over plain http when you did not allow it
- running code from somewhere you did not ask it to load code from
- the relayed transfer code (relay list check, TLS pin, Noise handshake, framing)
- a job started twice, or cancelled when it should not be

The Pogoro service, the hosts that run jobs and the relays are covered by the
policy linked above, not by this repository.

## Keeping your API key safe

- Keep the key on a server or in a CLI sign-in. Pass it as `PGR_API_KEY` or as
  `token`, and never commit it.
- The client keeps the key in a non-enumerable field, so `console.log(client)`
  and `JSON.stringify(client)` do not show it.
- The key goes only to the server URL you set. That URL must be https; plain
  http is allowed only to this machine, or with `allowInsecure` for a test
  server.
- API requests never follow redirects. A 3xx answer throws `redirect_refused`.
- Presigned storage URLs never receive the key, and must be https (loopback or
  `allowInsecure` aside).
- Use keys with limits (monthly spend, jobs per day, jobs at once, an end date)
  for automation, and the fewest scopes that work.

## Browsers

Do not use this SDK in a web page. Anyone who opens the page can read the API
key in it. In a page, `new Client()` throws `browser_refused` unless you pass
`dangerouslyAllowBrowser: true`. Pass that only when the key belongs to the
person running the page, such as a local tool. Call Pogoro from your server
instead.

## Trust model

**The server.** You trust the Pogoro server you sign in to. It decides where
jobs run, and it returns presigned URLs and relay tickets.

**Relayed transfer** (`transport: "relay"` or `"auto"`):

- **Relay list.** The SDK dials only relays named on a signed relay list, and
  checks each relay's TLS key against the SHA-256 pin on that list.
- **Pinning the list key.** The signature adds trust only when you pin the key
  with `PGR_RELAY_TICKET_PUBLIC_KEYS` or the `relayPublicKeys` option. Without a
  pin, the SDK uses the key the same server names. That protects against a
  tampered relay, but not against the server.
- **Host key.** The job host's key (`peer_key`) comes from the coordinator. The
  Noise handshake proves that the other end holds that key.
- **What encryption covers.** End-to-end encryption protects your files from the
  relays, which see only ciphertext, sizes and timing. It does not protect them
  from the coordinator, which picks the host and names its key.

**GPU packages:**

- A GPU job's packages are installed by a setup job and saved as two artifacts
  in your project, named from a hash of the image, architecture and package
  list. Later GPU jobs with the same packages reuse those artifacts by name.
- Anyone who can write artifacts in your project, whether a person or an API
  key with the artifacts scope, can therefore change what later GPU jobs
  unpack. Give artifact-write keys only to code you trust with your jobs.
- Before reusing them, the SDK checks only that both artifacts exist and that
  their files were written. The API does give each artifact's digest and size,
  but the SDK has no value of its own to compare them with: the packages are
  built in the job, not here. So it cannot tell a setup job's output from
  other bytes stored under the same name.
- A setup job's idempotency key (`pgr-setup:<sha256>`) is the SHA-256 of the
  exact body sent, and the server replays a key only for the same bytes. So a
  replayed setup job always ran that body; a different body under the key is
  refused, and the SDK moves to the next key. The SDK never cancels setup jobs.
- The server answers a key with no record of its own with the job stored under
  `key:cpu`, without comparing bodies. So caller keys ending in `:cpu` throw
  `RangeError`: `a:cpu` and `a` would otherwise share one job and its output.

**Your downloads.** `downloadArtifact(id, { verify: true })` and
`saveArtifact` check the bytes against the size and SHA-256 that the server
recorded for the artifact.

**Local code.** `runFile` bundles your file with esbuild. esbuild is found as
this package resolves it, never from the current directory. To use another
copy, pass it as the `esbuild` option.

## Supported versions

Fixes go into the newest release. Update with `npm install pogoro@latest`.
