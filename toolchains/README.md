# Toolchains

Pinned toolchains for the build environment. Each directory holds an install script with the exact
version and checksums; `scripts/setup-dev.sh` runs it. Bumping a version is its own commit,
with test results.

| Toolchain | Version | Used for |
| --- | --- | --- |
| wasi-sdk | 34.0 | clang for everything; WASI programs (`programs/`). Installed by `scripts/setup-dev.sh`. |
| musl | 1.2.5 | The POSIX sysroot: upstream musl plus our wasm32 port in `musl/overlay/`. Built by `pnpm sysroot` into `.cache/sysroot`. `musl/ossys-cc` is the compiler wrapper, `musl/ossys-c++` the same for C++ (it needs the libcxx port). |
| Go | 1.27.5 | OSSys Helper (`tools/ossys-helper`), for Windows and Linux. Fetched into `.cache/toolchains/go` by its `go.sh` at the first build; nothing else needs it. |
| Binaryen | 133 | `wasm-opt --asyncify`, which makes `fork` work. Fetched into `.cache/toolchains/binaryen`. |

## Ports

`ports/<name>/build.sh` builds a pinned upstream release with `musl/ossys-cc` and installs it
under `.cache/ports/out`, which `pnpm image` packs into the image. `pnpm ports` runs the base's recipes in the
order `ports/ports.json` gives, then each component's (`components.json`; the GNU userland, bash, coreutils,
grep, git and the rest, is the component `ossys-gnu`). The base has about ninety recipes; some of the first are:

| Port | Version | Patches |
| --- | --- | --- |
| dash | 0.5.12 | none |
| zlib | 1.4 | none; a static library in `.cache/ports/dev` for other ports, not in the image |
| openssl | 3.5.9 (LTS) | none; static `libcrypto.a` and `libssl.a` in `.cache/ports/dev` for Python, and `/bin/openssl`. Target `ossys-wasm32` (linux-generic32 without `-pthread` or `-ldl`); threads on (Python requires a thread-safe OpenSSL; nothing starts one: no thread pool), no asm, shared, DSO, engines, modules, async, legacy provider or secure heap; QUIC, DTLS, SRP, CT, OCSP, CMS, TS, CMP and the rarer algorithms (GOST, SM2/3/4, ARIA, Camellia, SEED, IDEA, RC2/4/5, Blowfish, CAST, MDC2, Whirlpool, DES, DSA, ML-DSA, SLH-DSA, SipHash, SIV, OCB, Argon2, BLAKE2) left out; `-Os`. Entropy is the `getrandom` syscall only (`-D__linux` lets it find it); OPENSSLDIR is `/etc/ssl`, so the default CA file is `/etc/ssl/cert.pem`, a link in `packages/image/root` to curl's bundle. Apache-2.0 |
| python | 3.14.10 | one, to an error message (a TLS handshake refused for want of the relay helper says so); our `_ossys` module, `zlib`, and `_ssl` and `_hashlib` (the openssl port) compiled in; `ensurepip` with its pip wheel shipped; no sqlite3, ctypes, readline, curses |
| ncurses | 6.6 | none; a static library (wide-character) in `.cache/ports/dev` for other ports, not in the image; the xterm descriptions are compiled in, so there is no terminfo database |
| vim | 9.2.1417 | none; a "normal" build linked with ncurses, as `/bin/vim` and `/bin/vi`, with `xxd`; part of the runtime (syntax, indent and filetype files for some forty languages; no help) in `/usr/share/vim/vim92`. The system vimrc is `packages/image/root/usr/share/vim/vimrc` |
| dropbear | 2026.94 | none; client only (no server, PAM, utmp, shadow or syslog), one multi-call binary as `ssh`, `dbclient`, `dropbearkey`, `dropbearconvert` and `scp`; libtomcrypt and libtommath bundled, zlib linked; aes-gcm switched on and `ssh_config` support on in `localoptions.h`. Needs sockets to connect |
| mbedtls | 3.6.8 (LTS) | none; static libraries in `.cache/ports/dev`, not in the image: a TLS 1.2 and 1.3 client with X.509 (ECDHE with ECDSA or RSA certificates; P-256/384/521 and X25519; AES-GCM, AES-CBC, ChaCha20-Poly1305; SHA-1/2, MD5), config trimmed with `scripts/config.py` (no server, DTLS, threading, assembly, timing, net_sockets, static-RSA and DH key exchange, PSK, small and Brainpool curves, DES, Camellia, ARIA). Entropy is `getrandom()` (through `syscall(SYS_getrandom)`, which the POSIX layer fills from `crypto.getRandomValues`), time is `time()`. Apache-2.0 OR GPL-2.0-or-later |
| curl | 8.23.0 | one, to an error message (`Recv failure: Not supported` gets a hint about the helper); `/bin/curl` and libcurl (static, in `.cache/ports/dev`) with the Mbed TLS backend and zlib; http, https and file, HTTP/1.1, IPv6 kept; no c-ares or threaded resolver (musl's `getaddrinfo`), no Unix sockets, libpsl, IDN, brotli, zstd; the wakeup is a pipe (no eventfd). The CA bundle is Mozilla's, as published at curl.se/ca, the copy dated 2026-11-05 (sha256 `427c0642...8497285`), installed as `/etc/ssl/certs/ca-certificates.crt`. curl's licence is MIT-like |
| libcxx | LLVM 23.1.0 (the release wasi-sdk 34.0's clang is) | none; libc++, libc++abi and the WebAssembly part of libunwind, compiled file by file with `ossys-cc` (no CMake), as static libraries and headers in the sysroot beside the C library, not in the image. Two flavours: without exceptions (`lib/`, what `ossys-c++` uses unless asked) and with WebAssembly's exceptions in their legacy instructions (`lib/eh/`, for `ossys-c++ -fexceptions`). No time zone database, std module, shared libraries or parallel back end; a threaded flavour with `OSSYS_PORT_THREADS=1` (untested). Its tests (`ports/libcxx/test`) are built by the recipe and run by the whole-stack tests. Apache-2.0 with LLVM exceptions |

Linking against these (for another port, e.g. ossys-gnu's git): with `CPPFLAGS=-I$ports/dev/include -DCURL_STATICLIB`
and `LDFLAGS=-L$ports/dev/lib`, the order is `-lcurl -lmbedtls -lmbedx509 -lmbedcrypto -lz`.
`$ports/dev/bin/curl-config` works (`--with-curl=$ports/dev`); `libcurl.pc` is installed but
lists `Requires: zlib`, and there is no `zlib.pc`, so pkg-config needs `--static` care or a
hand-made `zlib.pc`: prefer `curl-config` or the explicit line. Mbed TLS has no pkg-config
files or `-config` script; its headers are `$ports/dev/include/{mbedtls,psa}`.

Still to come: emsdk and pyodide-build,
wasm-tools and wit-bindgen (when the C and Rust bindings are generated).
