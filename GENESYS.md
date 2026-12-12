# Genesys fork of fails-components/webtransport

This fork publishes one package, `@gnsx/webtransport-transport-http3-quiche`: the HTTP/3 quiche transport with a fix
that lets WebKit browsers (Safari on macOS 26+, every browser on iOS/iPadOS 26+) use WebTransport. Everything else
stays upstream: Genesys installs `@fails-components/webtransport` from npm and points
`@fails-components/webtransport-transport-http3-quiche` at this package with an npm alias.

Branch `directive` holds the Genesys changes on top of an upstream release tag. Every change is wrapped in
`WITH_GENESYS` / `!WITH_GENESYS` markers (`git grep -n WITH_GENESYS`).

## The problem

Newer WebTransport over HTTP/3 drafts add session-level flow control. The server grants credit with capsules on the
CONNECT stream: `WT_MAX_STREAMS` (bidirectional and unidirectional) and `WT_MAX_DATA`. WebKit treats a session with
no credit as allowing zero streams and zero bytes. It connects, sends and receives datagrams, and accepts streams the
server opens, but a stream it opens itself never completes, and it never writes on a stream the server opened.

Google quiche parses these capsule types but never sends them, so WebKit waits forever. Chrome does not enforce
session credit, so it works without them. Upstream issue:
[fails-components/webtransport#490](https://github.com/fails-components/webtransport/issues/490).

## The fix

`transports/http3-quiche/src/http3serverstream.cc`: once the server has written its `200` for a WebTransport
CONNECT and the session is ready (`web_transport()->HeadersReceived(...)`), it writes three capsules on that stream:

| Capsule | Value |
| --- | --- |
| `WT_MAX_STREAMS` bidirectional | 2^32 |
| `WT_MAX_STREAMS` unidirectional | 2^32 |
| `WT_MAX_DATA` (type `0x190b4d3d`, a raw capsule: quiche has no struct for it) | 2^60, one QUIC varint |

Chrome's quiche drops these capsule types when it receives them. The QUIC transport parameters
(`initial_max_streams_*`, `initial_max_data`) still limit what the server accepts, so the large session credit only
stops WebKit from blocking itself. The fix lives in this binding's own source, not in the vendored quiche, so the
quiche submodule stays upstream.

Tested with the probe (`probe/`, see its README): an iPhone on iOS 27 passes all five checks, and so does Chrome
158 on Windows.

## Packaging

- The package ships its binaries: `build_<platform>_<arch>/Release/webtransport.node`, which `lib/index.js` loads
  before anything else. It has no `install` script, so installs never download or compile anything and pnpm needs no
  build approval for it. `npm run build-from-source` in `transports/http3-quiche` still builds from source.
- `.github/workflows/genesys-publish.yml` builds linux x64 and arm64, win32 x64, and darwin x64 and arm64, puts the
  binaries in one package and, when run with `publish`, stages it on npm with trusted publishing (OIDC, no token).
  The trusted publisher (this repository, `genesys-publish.yml`) allows staged publishing only, so a release goes
  live once a maintainer approves it with 2FA on npmjs.com, or with `npm stage list` then
  `npm stage approve <stage-id>`.
- Every run posts to Slack, like the genesys-monorepo publish workflows (same `notify-slack` action and
  `SLACK_WEBHOOK_GENESYS_DEPLOYMENT` webhook, a secret on this repository). Without the secret the run only warns.
- `test/package.json` points `@fails-components/webtransport-transport-http3-quiche` at the local
  `transports/http3-quiche` (the package's own name changed), so the tests and the probe run the local build.

## Updating from upstream

Merge the new upstream release tag into `directive`, keep the `WITH_GENESYS` blocks, set the package version to
`<upstream version>-gnsx.<n>`, rebuild, and run the probe on an iPhone. Drop the fork once quiche sends session
credit itself, or once every WebKit version still in use stops needing it.
