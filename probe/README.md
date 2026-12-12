# WebTransport probe

Checks whether a browser can use a WebTransport session to this repository's HTTP/3 server, the way the Genesys
game server runs it. It was written to test Safari and iOS browsers (WebKit), which need WebTransport session
flow-control credit from the server before they open a stream (see [GENESYS.md](../GENESYS.md)).

The phone page runs five checks:

| Check | What the browser does |
| --- | --- |
| Two-way stream from the browser | opens a bidirectional stream, sends `ping`, reads the echo (the game's reliable channel) |
| Datagram there and back | sends a datagram and reads the echo |
| One-way stream from the browser | opens a unidirectional stream and sends `one-way` |
| Stream opened by the server | reads `hello` on a stream the server opens |
| Browser replies on the server's stream | writes `reply` on that stream |

Without the flow-control patch, WebKit passes only the datagram check and the server-opened stream.

## Build

Node 24 or later. Clone with submodules, install without scripts, then build the native binding.

```sh
git clone --recurse-submodules --shallow-submodules git@github.com:directivegames/webtransport.git
cd webtransport
npm install --ignore-scripts
```

Linux and macOS (cmake and a C++ compiler):

```sh
cd transports/http3-quiche
npm run dobuild
```

Windows: `npm run dobuild` needs Visual Studio's "C++ Clang-cl" toolset and NASM. Without them, build with Ninja and
the clang-cl that ships with Visual Studio, from an "x64 Native Tools" prompt, with Visual Studio's CMake and Ninja
on `PATH`:

```bat
cd transports\http3-quiche
set _LINK_=delayimp.lib
npx cmake-js build -G Ninja -O build_win32_x64 --CDnapi_build_version=6 --CDCMAKE_BUILD_TYPE=Release ^
  --CDCMAKE_C_COMPILER=clang-cl --CDCMAKE_CXX_COMPILER=clang-cl --CDOPENSSL_NO_ASM=ON
mkdir build_win32_x64\Release
copy build_win32_x64\webtransport.node build_win32_x64\Release\
```

`_LINK_=delayimp.lib` supplies `__delayLoadHelper2`, which the Visual Studio generator adds by itself.
`OPENSSL_NO_ASM` avoids NASM at the cost of slower crypto, which is fine for testing.

## Run

From the repository root:

```sh
npm run probe
```

It opens a dashboard on `http://localhost:8788/` with a QR code for the phone. The phone page goes through a
Cloudflare quick tunnel, so install [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/).
The WebTransport connection itself goes straight to this machine over UDP 4433, so the phone must be on the same
Wi-Fi. On Windows the dashboard can add the firewall rule for that port.

A browser on the same machine can open `http://localhost:8787/` directly:

```sh
npm run probe -- --host 127.0.0.1 --no-tunnel
```

`npm run probe -- --help` lists the options (ports, `--no-open`, `--tunnel-protocol`).
