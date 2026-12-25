#!/usr/bin/env bash
# tunneld (/bin/tunneld): the WireGuard tunnel the Net module hands connections to (ADR 0114), OSSys's own program
# (tunneld.c beside this, BSD-3-Clause) built with three permissively licensed pieces, statically:
#   lwIP 2.2.1 (BSD-3-Clause), TCP/IP: IPv4 and IPv6, TCP, UDP, raw sockets for ICMP and ICMPv6, the DNS client
#     (lwipopts.h, arch/cc.h);
#   wireguard-lwip at a pinned commit (BSD-3-Clause; its blake2s.c from RFC 7693, Simplified BSD), WireGuard as an
#     lwIP interface, changed by wireguard-lwip.patch: RFC 6479's replay window of 8192 in place of 32, its encrypted
#     packets handed to the program in place of a UDP socket of lwIP's, 64 AllowedIPs, IPv6 inside the tunnel, and X25519 and
#     (X)ChaCha20-Poly1305 from
#   Monocypher 4.0.2 (CC0-1.0 or BSD-2-Clause), through wg-monocypher.h (OSSys's). wireguard-lwip's own X25519,
#     ChaCha20 and Poly1305 are not compiled.
# One thread, no fork: no Asyncify. It is a service started on demand (/sys/services/tunnel.json), not run by hand.
# Licences and the sources in /usr/share/doc/tunneld.
source "$(dirname "$0")/../lib.sh"
here="$(port tunneld)"
up_to_date tunneld "$here/tunneld.c" "$here/wireguard-lwip.patch" "$here/wg-monocypher.h" "$here/lwipopts.h" "$here/arch/cc.h" && [ -x "$out/bin/tunneld" ] && exit 0

lwip_url=https://github.com/lwip-tcpip/lwip/archive/refs/tags/STABLE-2_2_1_RELEASE.tar.gz lwip_sha=ce0b7461c0ad9602c376f0bf07c5eb7253b48c7bf66f011c6bf3e2a96731c539
wg_commit=cfba91666590e86bd67842c71cedf9a423be823a
wg_url=https://github.com/smartalock/wireguard-lwip/archive/$wg_commit.tar.gz wg_sha=cb44505fecf411390b09f2f8058244fa73442b6f57ec39c2cea3358e7c94c4ba
mono_url=https://monocypher.org/download/monocypher-4.0.2.tar.gz mono_sha=38d07179738c0c90677dba3ceb7a7b8496bcfea758ba1a53e803fed30ae0879c
lwip="$(fetch "$lwip_url" "$lwip_sha")"
wg="$(fetch "$wg_url" "$wg_sha")"
mono="$(fetch "$mono_url" "$mono_sha")"
(cd "$wg" && patch -p1 --quiet < "$here/wireguard-lwip.patch")

work="$ports/tunneld-build"
rm -rf "$work" && mkdir -p "$work"
L="$lwip/src"
sources=("$here/tunneld.c" "$L"/core/{init,def,dns,inet_chksum,ip,mem,memp,netif,pbuf,raw,stats,sys,tcp,tcp_in,tcp_out,timeouts,udp}.c
  "$L"/core/ipv4/*.c "$L"/core/ipv6/*.c "$wg"/src/{wireguard,wireguardif,crypto}.c "$wg/src/crypto/refc/blake2s.c" "$mono/src/monocypher.c")
export OSSYS_CC_NOASYNCIFY=1
# (-Os: 156 KiB where -O2 made 233; the crypto is far from the limit either way.)
quietly "$work/build.log" "$CC" -Os -flto -ffunction-sections -fdata-sections -Wl,--gc-sections -Wl,--strip-all \
  -I"$here" -I"$L/include" -I"$wg/src" -I"$mono/src" -o "$work/tunneld" "${sources[@]}"
install -D -m 755 "$work/tunneld" "$out/bin/tunneld"

doc="$out/usr/share/doc/tunneld"
rm -rf "$doc" && mkdir -p "$doc"
install -m 644 "$lwip/COPYING" "$doc/COPYING.lwIP"
install -m 644 "$wg/LICENSE" "$doc/LICENSE.wireguard-lwip"
sed -n '1,/\*\//p' "$wg/src/crypto/refc/blake2s.c" > "$doc/NOTICE.blake2s"
install -m 644 "$mono/LICENCE.md" "$doc/LICENCE.Monocypher.md"
cat > "$doc/SOURCE" <<EOT
tunneld: OSSys's WireGuard tunnel (/bin/tunneld), OSSys's own program (BSD-3-Clause, /usr/share/doc/ossys/LICENSE),
statically linked with:
  lwIP 2.2.1 (https://savannah.nongnu.org/projects/lwip/), BSD-3-Clause (COPYING.lwIP), unchanged.
    Source: $lwip_url
    SHA-256: $lwip_sha
  wireguard-lwip by Daniel Hope (https://github.com/smartalock/wireguard-lwip), commit $wg_commit,
    BSD-3-Clause (LICENSE.wireguard-lwip); its BLAKE2s is RFC 7693's (NOTICE.blake2s). Changed by OSSys
    (wireguard-lwip.patch): a replay window of 8192 packets (RFC 6479) in place of 32; encrypted packets handed to
    the program, not to a UDP socket of lwIP's; 64 AllowedIPs; IPv6 inside the tunnel (its AllowedIPs matched both
    ways, lwIP's IPv6 output); X25519 and (X)ChaCha20-Poly1305 from Monocypher (its
    own are not built in).
    Source: $wg_url
    SHA-256: $wg_sha
  Monocypher 4.0.2 (https://monocypher.org), CC0-1.0 or BSD-2-Clause, at the user's choice (LICENCE.Monocypher.md),
    unchanged.
    Source: $mono_url
    SHA-256: $mono_sha
Built for OSSys by toolchains/ports/tunneld/build.sh in the OSSys source tree (in /usr/share/doc/ossys-source), with
the patch, lwIP's options and tunneld.c beside it.
EOT
mark_built tunneld
echo "port: tunneld (lwIP 2.2.1, wireguard-lwip $wg_commit, Monocypher 4.0.2): $(( $(stat -c %s "$work/tunneld") / 1024 )) KiB"
