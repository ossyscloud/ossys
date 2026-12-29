/* tunneld: a WireGuard tunnel, for the Net module (OSSys, ADR 0114). BSD-3-Clause, as OSSys.

   The Net module sends a program's connection through the tunnel when its address is in the peer's AllowedIPs. This
   service is the tunnel: lwIP (TCP/IP) on one interface, wg0, which is wireguard-lwip's WireGuard (with Monocypher's
   X25519 and ChaCha20-Poly1305). It opens no socket of its own: the encrypted packets go to and come from the Net
   module, which sends them to the peer's endpoint as UDP through the relay. So the module stays the only party that
   talks to the network, and the tunnel's packets can never be routed into the tunnel again.

   It is a service started on demand (/sys/services/tunnel.json): the Services module listens on @ossys-tunnel,
   which only modules may connect to or listen on (net-local.ts), and the first connection, the Net module's, starts
   this program with the listening socket as descriptor 3. It has one thread: a poll loop over its connections, with
   lwIP's timers between. When the control connection closes (the tunnel turned off, changed, or the module gone) it
   exits, and a new one is started by the next connection.

   Each connection carries frames both ways: a type (one byte), a length (four bytes, low first), that many bytes.
   The first frame says what the connection is:
     C "key value" lines    the control connection, with the configuration: private, public, psk (base64 keys),
                            address a.b.c.d/n or an IPv6 one (one of each family at most), mtu, keepalive (seconds,
                            0 none), allowed a.b.c.d/n or an IPv6 prefix (one a line), endpoint a.b.c.d:port or
                            [IPv6]:port (the peer's, as the module resolved it). Answered K, or E,
                            after which the program ends (a refused configuration may leave lwIP half set up).
       then, from the module: P packet (an encrypted packet from the peer), S (status wanted), R (the relay was
                              lost and the module's UDP to the endpoint is a new one: a handshake now, so that
                              the peer learns the new address at once), L "port" (TCP connections are taken in
                              on that port of the tunnel's IPv4 address, one port at most; 0: none, as at the
                              start, and those taken in before are ended), X "id" (the one waiting is refused)
             to the module:   P packet (an encrypted packet for the peer), S "key value" lines (up 0|1,
                              handshake <ms since the last, or -1>, sent, received, streams <connections open>,
                              tcp <TCP connections lwIP holds, those closing included>, memory <bytes>, listen
                              <the port taken in, or 0>), as an answer and unasked whenever up changes,
                              A "id address port" (a connection has come in on L's port from there: it waits
                              for a J connection or an X, a few seconds)
     T "address port"       a TCP connection to that address (IPv4 or IPv6) inside the tunnel. Answered K when
                            connected, or E; then D bytes and F (no more will be sent) both ways
     J "id"                 the connection that came in as A's id, from now on as a T one: K, or E if it has gone
     I "address seq size timeout-ms"
                            one ICMP (or ICMPv6) echo; answered D "round-trip-us ttl", or E
     U ""                   a UDP socket inside the tunnel, on a port of its own, both families; answered K "port",
                            then D frames both ways, each one datagram: the length of the other end's address (one
                            byte, 4 or 16), the address, its port (two bytes, high first), then the data. Datagrams sent before the first handshake wait for it (16 at most);
                            if none is made in time the connection ends with E timed-out.
   E "error message": an error of the Net interface by name, and what to tell the user. */
#define _GNU_SOURCE
#include <errno.h>
#include <stdarg.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/random.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#include "lwip/init.h"
#include "lwip/inet_chksum.h"
#include "lwip/ip.h"
#include "lwip/ip4.h"
#include "lwip/netif.h"
#include "lwip/pbuf.h"
#include "lwip/icmp.h"
#include "lwip/icmp6.h"
#include "lwip/ip6.h"
#include "lwip/prot/ip6.h"
#include "lwip/raw.h"
#include "lwip/tcp.h"
#include "lwip/priv/tcp_priv.h"
#include "lwip/timeouts.h"
#include "lwip/udp.h"
#include "wireguard.h"
#include "wireguardif.h"
#include "wireguard-platform.h"

/* wireguard-lwip's receive function (a UDP callback there, with no socket of lwIP's here: wireguard-lwip.patch). */
void wireguardif_network_rx(void *arg, struct udp_pcb *pcb, struct pbuf *p, const ip_addr_t *addr, u16_t port);

#define MOST_CONNS 512
#define FRAME_LIMIT (1 << 20)
/* What may wait to be written to the module on the control connection before packets for it are dropped (as a full
   interface queue drops them: TCP inside the tunnel sends again). */
#define CONTROL_BACKLOG (4 << 20)
/* A stream's bytes from the module not yet taken by TCP: reading stops while this many wait. */
#define TX_HELD (128 * 1024)
/* How long a connection or an echo waits for the first handshake. */
#define HANDSHAKE_WAIT_MS 15000
/* Data sent with nothing back for this long means the peer has lost the session (it restarted, or the path changed):
   a new handshake, as WireGuard's own (KEEPALIVE_TIMEOUT + REKEY_TIMEOUT). wireguard-lwip has no such rule, and
   would otherwise go on sending into the lost session until REKEY_AFTER_TIME, two minutes. */
#define UNANSWERED_MS ((KEEPALIVE_TIMEOUT + REKEY_TIMEOUT) * 1000)
/* Handshake initiations from the peer (it may start one: we answer) taken at most this often, before the costly part
   (X25519) and after the cheap one (mac1): a flood of them with our public key costs little. */
#define INITIATION_GAP_MS 500
/* Connections come in (L): this many may wait for the module at once, each this long, and this many be open. More are
   reset. (Those whose handshake is not done yet are bounded by the listener's backlog, lwIP's, the same number.) */
#define MOST_ARRIVALS 32
#define ARRIVAL_WAIT_MS 5000
#define MOST_TAKEN 128

/* ---- The platform, for lwIP and wireguard-lwip ------------------------------------------------- */

static uint64_t now_us(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (uint64_t)t.tv_sec * 1000000u + (uint64_t)t.tv_nsec / 1000u;
}
u32_t sys_now(void) { return (u32_t)(now_us() / 1000u); }
uint32_t wireguard_sys_now(void) { return sys_now(); }
void wireguard_random_bytes(void *bytes, size_t size) {
  unsigned char *p = bytes;
  while (size) {
    size_t n = size > 256 ? 256 : size;
    if (getentropy(p, n) != 0) abort(); /* no randomness: no keys */
    p += n;
    size -= n;
  }
}
unsigned int tunneld_random(void) {
  unsigned int r;
  wireguard_random_bytes(&r, sizeof r);
  return r;
}
/* TAI64N: seconds since 1970 plus 2^62 and the 10 s TAI was ahead then, big-endian, then nanoseconds. Only the peer
   reads it, to refuse an initiation older than one it has seen: the real time keeps it increasing across restarts. */
void wireguard_tai64n_now(uint8_t *out) {
  struct timespec t;
  clock_gettime(CLOCK_REALTIME, &t);
  uint64_t s = 0x400000000000000aULL + (uint64_t)t.tv_sec;
  for (int i = 0; i < 8; i++) out[i] = (uint8_t)(s >> (56 - 8 * i));
  for (int i = 0; i < 4; i++) out[8 + i] = (uint8_t)((uint32_t)t.tv_nsec >> (24 - 8 * i));
}
/* Only an initiator here: no cookie replies are sent. */
bool wireguard_is_under_load(void) { return false; }

/* ---- Connections and frames ------------------------------------------------------------------ */

enum kind { NEW, CONTROL, STREAM, ECHO, DGRAM };
enum state { NONE, WAITING, CONNECTING, OPEN };

struct conn {
  int fd;
  enum kind kind;
  bool dead, closing;
  unsigned char *in, *out, *tx;
  size_t in_len, in_cap, out_len, out_at, out_cap, tx_len, tx_cap;
  /* A stream or an echo. */
  enum state state;
  ip_addr_t ip;
  u16_t port;
  uint64_t deadline;
  /* A stream. */
  struct tcp_pcb *pcb;
  bool tx_fin, shut, taken; /* (taken: it came in) */
  u32_t unrecved;
  /* An echo. */
  u16_t ident, seq, size;
  uint64_t sent_us;
  /* A UDP socket: its datagrams waiting for the first handshake, in `tx` as they came (address, port, data, each
     after a length of two bytes). */
  struct udp_pcb *udp;
  int held;
};

static struct conn *conns[MOST_CONNS];
static int nconns;
static struct conn *control;
/* A configuration was refused: the program ends once the module has heard why (finish). */
static bool refused;
static struct netif wg;
static u8_t peer = WIREGUARDIF_INVALID_INDEX;
static ip_addr_t endpoint;
static u16_t endpoint_port;
static uint64_t sent_bytes, received_bytes;
static struct raw_pcb *icmp, *icmp6;
/* The port connections are taken in on (none: NULL), and those that have come in and wait for the module. */
static struct tcp_pcb *listener;
static u16_t listen_port;
static struct arrival { u32_t id; struct tcp_pcb *pcb; uint64_t deadline; bool fin; } arrivals[MOST_ARRIVALS];
static u32_t next_arrival;
static u16_t next_ident;
/* When data first went to the peer with nothing back since (0: none waits); when data first came from it with nothing
   sent back since (WireGuard's passive keepalive is owed 10 s after: the peer's own rule above needs it); when an
   initiation was last taken. */
static u32_t unanswered_since, owed_since, last_initiation;
/* Milliseconds since one of those (kept odd, so that 0 means none: it may be a moment ahead of the clock). */
static int32_t since(u32_t then) { return (int32_t)(sys_now() - then); }

static struct wireguard_peer *the_peer(void) {
  return peer == WIREGUARDIF_INVALID_INDEX ? NULL : peer_lookup_by_peer_index((struct wireguard_device *)wg.state, peer);
}

static bool grow(unsigned char **buf, size_t *cap, size_t want) {
  if (want <= *cap) return true;
  size_t n = *cap ? *cap : 4096;
  while (n < want) n *= 2;
  unsigned char *b = realloc(*buf, n);
  if (!b) return false;
  *buf = b;
  *cap = n;
  return true;
}

/* Queues a frame for the connection (written by the loop). False if it could not be held. */
static bool put(struct conn *c, char type, const void *data, size_t len) {
  if (c->dead) return false;
  if (c->out_at && c->out_at == c->out_len) c->out_at = c->out_len = 0;
  if (!grow(&c->out, &c->out_cap, c->out_len + 5 + len)) return false;
  unsigned char *p = c->out + c->out_len;
  p[0] = (unsigned char)type;
  p[1] = (unsigned char)len, p[2] = (unsigned char)(len >> 8), p[3] = (unsigned char)(len >> 16), p[4] = (unsigned char)(len >> 24);
  if (len) memcpy(p + 5, data, len);
  c->out_len += 5 + len;
  return true;
}

static void say(struct conn *c, char type, const char *format, ...) __attribute__((format(printf, 3, 4)));
static void say(struct conn *c, char type, const char *format, ...) {
  char text[512];
  va_list args;
  va_start(args, format);
  int n = vsnprintf(text, sizeof text, format, args);
  va_end(args);
  put(c, type, text, n < 0 ? 0 : (size_t)n >= sizeof text ? sizeof text - 1 : (size_t)n);
}

/* An error to the module, and the connection is closed once it is written. */
static void fail(struct conn *c, const char *error, const char *message) {
  say(c, 'E', "%s %s", error, message);
  c->closing = true;
}

static bool tunnel_up(void) {
  return peer != WIREGUARDIF_INVALID_INDEX && wireguardif_peer_is_up(&wg, peer, NULL, NULL) == ERR_OK;
}

/* The encrypted packet wireguard-lwip sends to the peer: to the module, which sends it to the endpoint. */
err_t wireguardif_outer_output(struct pbuf *q) {
  if (!control || control->dead || control->out_len - control->out_at > CONTROL_BACKLOG) return ERR_MEM;
  size_t at = control->out_len;
  if (!put(control, 'P', NULL, 0) || !grow(&control->out, &control->out_cap, control->out_len + q->tot_len)) return ERR_MEM;
  pbuf_copy_partial(q, control->out + control->out_len, q->tot_len, 0);
  control->out_len += q->tot_len;
  unsigned char *p = control->out + at;
  p[1] = (unsigned char)q->tot_len, p[2] = (unsigned char)(q->tot_len >> 8), p[3] = p[4] = 0;
  sent_bytes += q->tot_len;
  /* (Data, not a keepalive, which is a header and a tag alone: an answer is due. Anything sent answers the peer.) */
  if (!unanswered_since && q->tot_len > 32 && control->out[at + 5] == 4) unanswered_since = sys_now() | 1;
  owed_since = 0;
  return ERR_OK;
}

/* ---- Configuration ----------------------------------------------------------------------------- */

/* An address with a prefix, of either family, and its mask (of the same family). */
static bool prefix(const char *text, ip_addr_t *ip, ip_addr_t *mask) {
  char a[64];
  int bits = -1;
  if (sscanf(text, "%63[0-9a-fA-F.:]/%d", a, &bits) < 1 || !ipaddr_aton(a, ip)) return false;
  int most = IP_IS_V6(ip) ? 128 : 32;
  if (bits == -1) bits = most;
  if (bits < 0 || bits > most) return false;
  if (IP_IS_V6(ip)) {
    ip_addr_copy_from_ip6(*mask, *IP6_ADDR_ANY6);
    for (int i = 0; i < 4; i++) {
      int b = bits - 32 * i;
      ip_2_ip6(mask)->addr[i] = b >= 32 ? 0xffffffffu : b <= 0 ? 0 : lwip_htonl(0xffffffffu << (32 - b));
    }
  } else ip_addr_set_ip4_u32_val(*mask, bits ? lwip_htonl(0xffffffffu << (32 - bits)) : 0);
  return true;
}

static char private_key[64], public_key[64];
static uint8_t psk[32];

/* Sets the tunnel up from the C frame's lines; NULL, or what was wrong (and then the program ends: refused). */
static const char *configure(char *text) {
  bool have_psk = false;
  ip_addr_t address, netmask, address6, allowed[WIREGUARD_MAX_SRC_IPS], masks[WIREGUARD_MAX_SRC_IPS];
  int nallowed = 0;
  int mtu = WIREGUARDIF_MTU, keepalive = 0;
  ip_addr_set_zero_ip4(&address);
  ip_addr_set_zero_ip4(&netmask);
  ip_addr_set_zero_ip6(&address6);
  for (char *line = strtok(text, "\n"); line; line = strtok(NULL, "\n")) {
    char *value = strchr(line, ' ');
    if (!value) continue;
    *value++ = 0;
    if (!strcmp(line, "private")) snprintf(private_key, sizeof private_key, "%s", value);
    else if (!strcmp(line, "public")) snprintf(public_key, sizeof public_key, "%s", value);
    else if (!strcmp(line, "psk")) {
      size_t n = sizeof psk;
      if (!wireguard_base64_decode(value, psk, &n) || n != 32) return "the preshared key is not 32 bytes of base64";
      have_psk = true;
    } else if (!strcmp(line, "address")) {
      ip_addr_t a, m;
      if (!prefix(value, &a, &m)) return "the address is not an address with a prefix";
      if (IP_IS_V6(&a)) address6 = a;
      else address = a, netmask = m;
    } else if (!strcmp(line, "mtu")) mtu = atoi(value);
    else if (!strcmp(line, "keepalive")) keepalive = atoi(value);
    else if (!strcmp(line, "allowed")) {
      if (nallowed == WIREGUARD_MAX_SRC_IPS) return "too many AllowedIPs (64 at most)";
      if (!prefix(value, &allowed[nallowed], &masks[nallowed])) return "an AllowedIPs entry is not an address with a prefix";
      nallowed++;
    } else if (!strcmp(line, "endpoint")) {
      /* (Only what wireguard-lwip is told the peer's address is: the module does the sending.) */
      char a[48];
      int port = 0;
      if ((sscanf(value, "[%47[0-9a-fA-F:.]]:%d", a, &port) != 2 && sscanf(value, "%47[0-9.]:%d", a, &port) != 2) || !ipaddr_aton(a, &endpoint) || port < 1 || port > 65535)
        return "the endpoint is not an address and port";
      endpoint_port = (u16_t)port;
    }
  }
  if (ip_addr_isany(&address) && ip_addr_isany(&address6)) return "no address for the tunnel";
  if (!nallowed) return "no AllowedIPs";
  if (ip_addr_isany(&endpoint)) return "no endpoint";
  if (mtu < 1280 || mtu > 1420) return "the MTU must be from 1280 to 1420";
  if (keepalive < 0 || keepalive > 65535) return "the keepalive must be from 0 to 65535 seconds";
  if (keepalive == WIREGUARDIF_KEEPALIVE_DEFAULT) keepalive--; /* (that number means "10 s" to wireguard-lwip) */
  struct wireguardif_init_data init = { .private_key = private_key, .listen_port = 0, .bind_netif = NULL };
  ip_addr_t gateway;
  ip_addr_set_zero(&gateway);
  if (!netif_add(&wg, ip_2_ip4(&address), ip_2_ip4(&netmask), ip_2_ip4(&gateway), &init, wireguardif_init, ip_input)) return "the private key is not 32 bytes of base64";
  wg.mtu = (u16_t)mtu;
  if (!ip_addr_isany(&address6)) {
    /* (Valid at once: a point-to-point interface, no duplicate to detect.) */
    netif_ip6_addr_set(&wg, 0, ip_2_ip6(&address6));
    netif_ip6_addr_set_state(&wg, 0, IP6_ADDR_PREFERRED);
  }
  netif_set_default(&wg);
  netif_set_up(&wg);
  struct wireguardif_peer p;
  wireguardif_peer_init(&p);
  p.public_key = public_key;
  p.preshared_key = have_psk ? psk : NULL;
  p.allowed_ip = allowed[0];
  p.allowed_mask = masks[0];
  p.endpoint_ip = endpoint;
  p.endport_port = endpoint_port;
  p.keep_alive = (u16_t)keepalive;
  /* (wireguard-lwip refuses a key whose shared secret with ours is all zeros: wg_x25519 in wg-monocypher.h.) */
  if (wireguardif_add_peer(&wg, &p, &peer) != ERR_OK || peer == WIREGUARDIF_INVALID_INDEX) return "the peer's public key is not 32 bytes of base64, or its shared secret with the private key is all zeros (a point of small order)";
  for (int i = 1; i < nallowed; i++) wireguardif_add_allowed_ip(&wg, peer, &allowed[i], &masks[i]);
  memset(private_key, 0, sizeof private_key);
  memset(psk, 0, sizeof psk);
  /* Keeps trying to make a handshake from now on (wireguard-lwip's timer, every 400 ms). */
  wireguardif_connect(&wg, peer);
  return NULL;
}

static void status(struct conn *c) {
  long long age = -1;
  struct wireguard_peer *p = the_peer();
  if (p && p->last_session_millis) age = (long long)(u32_t)(sys_now() - p->last_session_millis);
  int tcp = 0;
  for (struct tcp_pcb *t = tcp_active_pcbs; t; t = t->next) tcp++;
  for (struct tcp_pcb *t = tcp_tw_pcbs; t; t = t->next) tcp++;
  say(c, 'S', "up %d\nhandshake %lld\nsent %llu\nreceived %llu\nstreams %d\ntcp %d\nmemory %lu\nlisten %u\n", tunnel_up(), age,
      (unsigned long long)sent_bytes, (unsigned long long)received_bytes, nconns - 1, tcp, (unsigned long)__builtin_wasm_memory_size(0) * 65536ul, (unsigned)listen_port);
}

/* ---- Streams: TCP inside the tunnel ------------------------------------------------------------ */

static void flush_tx(struct conn *c) {
  if (!c->pcb || c->state != OPEN) return;
  size_t at = 0;
  while (at < c->tx_len) {
    u32_t room = tcp_sndbuf(c->pcb);
    if (!room || tcp_sndqueuelen(c->pcb) >= TCP_SND_QUEUELEN - 4) break;
    size_t n = c->tx_len - at;
    if (n > room) n = room;
    if (n > 0xffff) n = 0xffff;
    if (tcp_write(c->pcb, c->tx + at, (u16_t)n, TCP_WRITE_FLAG_COPY) != ERR_OK) break;
    at += n;
  }
  if (at) {
    memmove(c->tx, c->tx + at, c->tx_len - at);
    c->tx_len -= at;
  }
  if (!c->tx_len && c->tx_fin && !c->shut) {
    c->shut = true;
    tcp_shutdown(c->pcb, 0, 1);
  }
  tcp_output(c->pcb);
}

static err_t on_sent(void *arg, struct tcp_pcb *pcb, u16_t len) {
  (void)pcb, (void)len;
  flush_tx(arg);
  return ERR_OK;
}

static err_t on_recv(void *arg, struct tcp_pcb *pcb, struct pbuf *p, err_t err) {
  struct conn *c = arg;
  (void)err;
  if (!p) { put(c, 'F', NULL, 0); return ERR_OK; }
  size_t at = c->out_len;
  if (!put(c, 'D', NULL, 0) || !grow(&c->out, &c->out_cap, c->out_len + p->tot_len)) {
    /* No memory for it: lwIP keeps it and offers it again. */
    if (c->out_len > at) c->out_len = at;
    return ERR_MEM;
  }
  pbuf_copy_partial(p, c->out + c->out_len, p->tot_len, 0);
  c->out_len += p->tot_len;
  unsigned char *h = c->out + at;
  h[1] = (unsigned char)p->tot_len, h[2] = (unsigned char)(p->tot_len >> 8), h[3] = h[4] = 0;
  c->unrecved += p->tot_len;
  (void)pcb;
  pbuf_free(p);
  return ERR_OK;
}

static void on_err(void *arg, err_t err) {
  struct conn *c = arg;
  c->pcb = NULL; /* lwIP has freed it */
  if (c->state == CONNECTING) fail(c, err == ERR_RST ? "connection-refused" : "timed-out", err == ERR_RST ? "" : "no answer from inside the tunnel");
  else fail(c, err == ERR_RST ? "connection-reset" : "connection-aborted", "");
}

static err_t on_connected(void *arg, struct tcp_pcb *pcb, err_t err) {
  struct conn *c = arg;
  (void)pcb, (void)err;
  c->state = OPEN;
  put(c, 'K', NULL, 0);
  flush_tx(c);
  return ERR_OK;
}

static void start_stream(struct conn *c) {
  c->pcb = tcp_new_ip_type(IP_GET_TYPE(&c->ip));
  if (!c->pcb) { fail(c, "too-many", "tunneld has no memory for another connection"); return; }
  tcp_arg(c->pcb, c);
  tcp_recv(c->pcb, on_recv);
  tcp_sent(c->pcb, on_sent);
  tcp_err(c->pcb, on_err);
  tcp_nagle_disable(c->pcb);
  c->state = CONNECTING;
  err_t e = tcp_connect(c->pcb, &c->ip, c->port, on_connected);
  if (e != ERR_OK) {
    tcp_abort(c->pcb);
    c->pcb = NULL;
    fail(c, "network-unreachable", "the tunnel's interface would not take it");
  }
}

/* ---- Connections that come in, on the one port L names ------------------------------------------- */

/* While one waits, what it sends stays with lwIP (refused, and so offered again), which holds its window shut. */
static err_t on_early(void *arg, struct tcp_pcb *pcb, struct pbuf *p, err_t err) {
  (void)pcb, (void)err;
  if (p) return ERR_MEM;
  ((struct arrival *)arg)->fin = true;
  return ERR_OK;
}
static void on_early_err(void *arg, err_t err) {
  (void)err;
  ((struct arrival *)arg)->pcb = NULL; /* lwIP has freed it */
}

static err_t on_accept(void *arg, struct tcp_pcb *pcb, err_t err) {
  (void)arg;
  if (err != ERR_OK || !pcb || !control || control->dead) return ERR_CONN; /* (lwIP resets it) */
  int open = 0;
  for (int i = 0; i < nconns; i++) open += conns[i]->taken;
  struct arrival *a = NULL;
  for (int i = 0; i < MOST_ARRIVALS && !a; i++) if (!arrivals[i].pcb) a = &arrivals[i];
  if (!a || open >= MOST_TAKEN) return ERR_CONN;
  *a = (struct arrival){ .id = ++next_arrival, .pcb = pcb, .deadline = now_us() + ARRIVAL_WAIT_MS * 1000ull };
  tcp_arg(pcb, a);
  tcp_recv(pcb, on_early);
  tcp_err(pcb, on_early_err);
  say(control, 'A', "%lu %s %u", (unsigned long)a->id, ipaddr_ntoa(&pcb->remote_ip), (unsigned)pcb->remote_port);
  return ERR_OK;
}

static struct arrival *arrival(const char *id) {
  u32_t n = (u32_t)strtoul(id, NULL, 10);
  for (int i = 0; i < MOST_ARRIVALS; i++) if (arrivals[i].pcb && arrivals[i].id == n) return &arrivals[i];
  return NULL;
}

/* Resets one that waits. */
static void turn_away(struct arrival *a) {
  struct tcp_pcb *pcb = a->pcb;
  a->pcb = NULL;
  tcp_arg(pcb, NULL);
  tcp_err(pcb, NULL);
  tcp_abort(pcb);
}

/* Takes connections in on `port` of the tunnel's IPv4 address from now on, and on no other (0: on none). */
static void listen_on(int port) {
  if (listener) tcp_close(listener);
  listener = NULL;
  listen_port = 0;
  for (int i = 0; i < MOST_ARRIVALS; i++) if (arrivals[i].pcb) turn_away(&arrivals[i]);
  for (int i = 0; i < nconns; i++) if (conns[i]->taken) conns[i]->dead = true;
  if (port < 1024 || port > 65535 || ip4_addr_isany(netif_ip4_addr(&wg))) return;
  struct tcp_pcb *p = tcp_new_ip_type(IPADDR_TYPE_V4), *l;
  if (!p) return;
  ip_set_option(p, SOF_REUSEADDR); /* (connections taken in before may still be closing on the port) */
  if (tcp_bind(p, netif_ip_addr4(&wg), (u16_t)port) != ERR_OK || !(l = tcp_listen_with_backlog(p, MOST_ARRIVALS))) {
    tcp_close(p);
    return;
  }
  listener = l;
  listen_port = (u16_t)port;
  tcp_accept(l, on_accept);
}

/* One that waited is this connection's from now on: as a T connection that is open. */
static void take_arrival(struct conn *c, struct arrival *a) {
  c->kind = STREAM;
  c->taken = true;
  c->pcb = a->pcb;
  c->ip = a->pcb->remote_ip;
  c->state = OPEN;
  a->pcb = NULL;
  tcp_arg(c->pcb, c);
  tcp_recv(c->pcb, on_recv);
  tcp_sent(c->pcb, on_sent);
  tcp_err(c->pcb, on_err);
  tcp_nagle_disable(c->pcb);
  put(c, 'K', NULL, 0);
  if (a->fin) put(c, 'F', NULL, 0);
}

/* ---- Echoes: ICMP inside the tunnel ------------------------------------------------------------ */

static u8_t on_icmp(void *arg, struct raw_pcb *pcb, struct pbuf *p, const ip_addr_t *addr) {
  (void)arg, (void)pcb;
  /* (The packet from its IP header: IPv4's, or IPv6's with no extension headers, as an echo reply has.) */
  bool v6 = IP_HDR_GET_VERSION(p->payload) == 6;
  if (p->len < (v6 ? IP6_HLEN : IP_HLEN)) return 0;
  const struct ip_hdr *ip = p->payload;
  u16_t hlen = v6 ? IP6_HLEN : (u16_t)(IPH_HL(ip) * 4);
  unsigned ttl = v6 ? ((const u8_t *)p->payload)[7] : IPH_TTL(ip);
  if (p->len < hlen + sizeof(struct icmp_echo_hdr)) return 0;
  const struct icmp_echo_hdr *h = (const struct icmp_echo_hdr *)((const u8_t *)p->payload + hlen);
  if (ICMPH_TYPE(h) != (v6 ? ICMP6_TYPE_EREP : ICMP_ER)) return 0;
  for (int i = 0; i < nconns; i++) {
    struct conn *c = conns[i];
    if (c->kind == ECHO && c->state == OPEN && !c->closing && lwip_ntohs(h->id) == c->ident && lwip_ntohs(h->seqno) == c->seq && ip_addr_cmp(addr, &c->ip)) {
      say(c, 'D', "%llu %u", (unsigned long long)(now_us() - c->sent_us), ttl);
      c->closing = true;
    }
  }
  return 0; /* (not taken: lwIP frees it) */
}

static void send_echo(struct conn *c) {
  struct pbuf *p = pbuf_alloc(PBUF_IP, (u16_t)(sizeof(struct icmp_echo_hdr) + c->size), PBUF_RAM);
  if (!p) { fail(c, "too-many", "tunneld has no memory for an echo"); return; }
  struct icmp_echo_hdr *h = p->payload;
  bool v6 = IP_IS_V6(&c->ip);
  ICMPH_TYPE_SET(h, v6 ? ICMP6_TYPE_EREQ : ICMP_ECHO);
  ICMPH_CODE_SET(h, 0);
  h->id = lwip_htons(c->ident);
  h->seqno = lwip_htons(c->seq);
  h->chksum = 0;
  for (u16_t i = 0; i < c->size; i++) ((u8_t *)(h + 1))[i] = (u8_t)i;
  if (!v6) h->chksum = inet_chksum(h, p->len); /* (ICMPv6's covers the addresses: lwIP's raw socket works it out) */
  c->sent_us = now_us();
  c->state = OPEN;
  if (raw_sendto(v6 ? icmp6 : icmp, p, &c->ip) != ERR_OK) fail(c, "network-unreachable", "the tunnel's interface would not take it");
  pbuf_free(p);
}

/* ---- UDP inside the tunnel ------------------------------------------------------------------------ */

static void on_udp(void *arg, struct udp_pcb *pcb, struct pbuf *p, const ip_addr_t *addr, u16_t port) {
  struct conn *c = arg;
  (void)pcb;
  unsigned char head[19];
  size_t n = IP_IS_V6(addr) ? 16 : 4;
  head[0] = (unsigned char)n;
  if (n == 16) memcpy(head + 1, ip_2_ip6(addr)->addr, 16);
  else memcpy(head + 1, &ip_2_ip4(addr)->addr, 4);
  head[1 + n] = (unsigned char)(port >> 8), head[2 + n] = (unsigned char)port;
  size_t at = c->out_len;
  /* (A datagram that cannot be held now is dropped, as a full socket buffer drops it.) */
  if (c->out_len - c->out_at < CONTROL_BACKLOG && put(c, 'D', head, 3 + n) && grow(&c->out, &c->out_cap, c->out_len + p->tot_len)) {
    pbuf_copy_partial(p, c->out + c->out_len, p->tot_len, 0);
    c->out_len += p->tot_len;
    size_t len = 3 + n + (size_t)p->tot_len;
    unsigned char *h = c->out + at;
    h[1] = (unsigned char)len, h[2] = (unsigned char)(len >> 8), h[3] = h[4] = 0;
  } else if (c->out_len > at) c->out_len = at;
  pbuf_free(p);
}

/* Sends one datagram (the address's length, the address, port, data) through the tunnel. */
static void send_udp(struct conn *c, const unsigned char *d, size_t len) {
  size_t n = len ? d[0] : 0, head = 3 + n;
  if ((n != 4 && n != 16) || len < head || len - head > 0xffff - 48) return;
  ip_addr_t to;
  if (n == 4) IP_ADDR4(&to, d[1], d[2], d[3], d[4]);
  else { ip_addr_copy_from_ip6(to, *IP6_ADDR_ANY6); memcpy(ip_2_ip6(&to)->addr, d + 1, 16); }
  struct pbuf *p = pbuf_alloc(PBUF_TRANSPORT, (u16_t)(len - head), PBUF_RAM);
  if (!p) return;
  memcpy(p->payload, d + head, len - head);
  udp_sendto(c->udp, p, &to, (u16_t)(d[1 + n] << 8 | d[2 + n]));
  pbuf_free(p);
}

static void start_udp(struct conn *c) {
  c->udp = udp_new_ip_type(IPADDR_TYPE_ANY);
  if (!c->udp || udp_bind(c->udp, IP_ANY_TYPE, 0) != ERR_OK) { fail(c, "too-many", "tunneld has no memory for another socket"); return; }
  udp_recv(c->udp, on_udp, c);
  say(c, 'K', "%u", (unsigned)c->udp->local_port);
}

/* ---- The first frame of a connection, and those after it ---------------------------------------- */

static void opened(struct conn *c) {
  if (c->kind == STREAM) start_stream(c);
  else if (c->kind == DGRAM) {
    /* What waited for the handshake goes now. */
    for (size_t at = 0; at + 2 <= c->tx_len;) {
      size_t n = (size_t)c->tx[at] << 8 | c->tx[at + 1];
      send_udp(c, c->tx + at + 2, n);
      at += 2 + n;
    }
    c->tx_len = 0;
    c->held = 0;
    c->state = OPEN;
  } else send_echo(c);
}

static void frame(struct conn *c, char type, unsigned char *data, size_t len) {
  if (c->kind == NEW) {
    data[len] = 0;
    if (type == 'C') {
      if (control) { fail(c, "invalid", "the tunnel is already configured"); return; }
      const char *why = configure((char *)data);
      memset(data, 0, len);
      memset(private_key, 0, sizeof private_key);
      memset(psk, 0, sizeof psk);
      if (why) {
        /* Refused: lwIP and wireguard-lwip may be half set up, so this program goes, once the module has the reason
           (finish ends it); the next connection starts another. */
        refused = true;
        fail(c, "invalid", why);
        return;
      }
      c->kind = CONTROL;
      control = c;
      put(c, 'K', NULL, 0);
      return;
    }
    if (!control) { fail(c, "network-down", "the tunnel is not configured"); return; }
    char a[64];
    int port = 0, seq = 0, size = 0, timeout = 0;
    if (type == 'T' && sscanf((char *)data, "%63s %d", a, &port) == 2 && ipaddr_aton(a, &c->ip) && port > 0 && port < 65536) {
      c->kind = STREAM;
      c->port = (u16_t)port;
      c->deadline = now_us() + HANDSHAKE_WAIT_MS * 1000ull;
    } else if (type == 'I' && sscanf((char *)data, "%63s %d %d %d", a, &seq, &size, &timeout) == 4 && ipaddr_aton(a, &c->ip) && size >= 0 && size <= 1400) {
      c->kind = ECHO;
      c->ident = ++next_ident;
      c->seq = (u16_t)seq;
      c->size = (u16_t)size;
      c->deadline = now_us() + (uint64_t)(timeout > 0 ? timeout : 10000) * 1000ull;
    } else if (type == 'J') {
      struct arrival *a = arrival((char *)data);
      if (a) take_arrival(c, a);
      else fail(c, "connection-reset", "");
      return;
    } else if (type == 'U') {
      c->kind = DGRAM;
      c->deadline = now_us() + HANDSHAKE_WAIT_MS * 1000ull;
      start_udp(c);
      if (tunnel_up()) c->state = OPEN;
      else c->state = NONE; /* (WAITING only once a datagram waits) */
      return;
    } else { fail(c, "invalid", "tunneld did not understand what was asked"); return; }
    c->state = WAITING;
    if (tunnel_up()) opened(c);
    return;
  }
  if (c->kind == CONTROL) {
    if (type == 'P' && len) {
      if (len > 0xffff) return;
      if (len == sizeof(struct message_handshake_initiation) && data[0] == MESSAGE_HANDSHAKE_INITIATION) {
        const struct message_handshake_initiation *m = (const void *)data;
        if (!wireguard_check_mac1(wg.state, data, len - 2 * WIREGUARD_COOKIE_LEN, m->mac1)) return;
        if (last_initiation && since(last_initiation) < INITIATION_GAP_MS) return;
        last_initiation = sys_now() | 1;
      }
      struct pbuf *p = pbuf_alloc(PBUF_RAW, (u16_t)len, PBUF_RAM);
      if (!p) return;
      memcpy(p->payload, data, len);
      received_bytes += len;
      struct wireguard_peer *w = the_peer();
      u32_t heard = w ? w->last_rx : 0;
      wireguardif_network_rx(wg.state, NULL, p, &endpoint, endpoint_port);
      /* (Something authentic came back: what was sent is answered; if it was data, an answer is owed.) */
      if (w && w->last_rx != heard) {
        unanswered_since = 0;
        if (len > 32 && data[0] == MESSAGE_TRANSPORT_DATA && !owed_since) owed_since = sys_now() | 1;
      }
    } else if (type == 'S') status(c);
    else if (type == 'L') { data[len] = 0; listen_on(atoi((char *)data)); }
    else if (type == 'X') {
      data[len] = 0;
      struct arrival *a = arrival((char *)data);
      if (a) turn_away(a);
    }
    else if (type == 'R') {
      struct wireguard_peer *w = the_peer();
      if (w) w->send_handshake = true;
    }
    return;
  }
  if (c->kind == DGRAM) {
    if (type != 'D' || len < 7 || len > 0xffff) return;
    if (c->state == OPEN && tunnel_up()) { send_udp(c, data, len); return; }
    /* Before the first handshake (or while a new one is made): held, a few, until it is made or the time is up. */
    if (c->held >= 16 || !grow(&c->tx, &c->tx_cap, c->tx_len + 2 + len)) return;
    if (c->state != WAITING) { c->state = WAITING; c->deadline = now_us() + HANDSHAKE_WAIT_MS * 1000ull; }
    c->tx[c->tx_len] = (unsigned char)(len >> 8), c->tx[c->tx_len + 1] = (unsigned char)len;
    memcpy(c->tx + c->tx_len + 2, data, len);
    c->tx_len += 2 + len;
    c->held++;
    return;
  }
  if (c->kind == STREAM) {
    if (type == 'D' && len) {
      if (!grow(&c->tx, &c->tx_cap, c->tx_len + len)) { fail(c, "too-many", "tunneld has no memory"); return; }
      memcpy(c->tx + c->tx_len, data, len);
      c->tx_len += len;
      flush_tx(c);
    } else if (type == 'F') {
      c->tx_fin = true;
      flush_tx(c);
    }
  }
}

/* Reads what is waiting and acts on each whole frame. False at the end (or an error). What is read goes into one
   buffer shared by every connection; a connection keeps only the start of a frame not yet whole (so a thousand idle
   connections hold no read buffer each). */
static unsigned char shared_in[256 * 1024 + 1];
static bool take(struct conn *c) {
  unsigned char *buf;
  size_t have;
  if (c->in_len) {
    if (!grow(&c->in, &c->in_cap, c->in_len + 65536 + 1)) return false;
    ssize_t r = read(c->fd, c->in + c->in_len, 65536);
    if (r < 0) return errno == EAGAIN || errno == EINTR;
    if (r == 0) return false;
    buf = c->in, have = c->in_len + (size_t)r;
  } else {
    ssize_t r = read(c->fd, shared_in, sizeof shared_in - 1);
    if (r < 0) return errno == EAGAIN || errno == EINTR;
    if (r == 0) return false;
    buf = shared_in, have = (size_t)r;
  }
  size_t at = 0;
  while (have - at >= 5 && !c->dead) {
    unsigned char *h = buf + at;
    size_t len = h[1] | (size_t)h[2] << 8 | (size_t)h[3] << 16 | (size_t)h[4] << 24;
    if (len > FRAME_LIMIT) return false;
    if (have - at < 5 + len) break;
    /* (A zero after the bytes for the text frames: there is room, as either buffer is kept one byte larger.) */
    unsigned char keep = h[5 + len];
    frame(c, (char)h[0], h + 5, len);
    h[5 + len] = keep;
    at += 5 + len;
  }
  size_t left = have - at;
  if (buf == shared_in) {
    if (left && (!grow(&c->in, &c->in_cap, left + 1) || !memcpy(c->in, shared_in + at, left))) return false;
  } else memmove(c->in, c->in + at, left);
  c->in_len = left;
  return true;
}

static void finish(struct conn *c) {
  if (c->pcb) {
    tcp_arg(c->pcb, NULL);
    tcp_recv(c->pcb, NULL);
    tcp_sent(c->pcb, NULL);
    tcp_err(c->pcb, NULL);
    if (tcp_close(c->pcb) != ERR_OK) tcp_abort(c->pcb);
    c->pcb = NULL;
  }
  if (c->udp) udp_remove(c->udp);
  close(c->fd);
  if (c->in) memset(c->in, 0, c->in_cap); /* (the configuration may have passed through it) */
  free(c->in), free(c->out), free(c->tx);
  if (c == control || refused) {
    /* The module has finished with the tunnel, or its configuration was refused: so has this program. The next
       connection starts another. (Not a failure, for the Services module: nothing to start again at once.) */
    exit(0);
  }
  free(c);
}

/* Writes what waits for the module; lets TCP take more once it has gone. */
static void drain(struct conn *c) {
  while (c->out_at < c->out_len) {
    ssize_t w = write(c->fd, c->out + c->out_at, c->out_len - c->out_at);
    if (w < 0) {
      if (errno == EAGAIN || errno == EINTR) break;
      c->dead = true;
      return;
    }
    c->out_at += (size_t)w;
  }
  if (c->out_at == c->out_len) c->out_at = c->out_len = 0;
  else if (c->out_at > c->out_cap / 2) {
    memmove(c->out, c->out + c->out_at, c->out_len - c->out_at);
    c->out_len -= c->out_at;
    c->out_at = 0;
  }
  if (c->pcb && c->unrecved && c->out_len - c->out_at < TX_HELD) {
    while (c->unrecved) {
      u16_t n = c->unrecved > 0xffff ? 0xffff : (u16_t)c->unrecved;
      tcp_recved(c->pcb, n);
      c->unrecved -= n;
    }
  }
  if (c->closing && c->out_at == c->out_len) c->dead = true;
}

int main(void) {
  const char *fds = getenv("LISTEN_FDS");
  if (!fds || atoi(fds) < 1) {
    fputs("tunneld: this is the service Tunnel, started by the Net module through its socket (see *services Tunnel); it is not run by hand\n", stderr);
    return 2;
  }
  signal(SIGPIPE, SIG_IGN);
  lwip_init();
  icmp = raw_new(IP_PROTO_ICMP);
  icmp6 = raw_new_ip6(IP6_NEXTH_ICMP6);
  if (!icmp || !icmp6) return 1;
  icmp6->chksum_reqd = 1, icmp6->chksum_offset = 2;
  raw_recv(icmp, on_icmp, NULL);
  raw_recv(icmp6, on_icmp, NULL);
  fcntl(3, F_SETFL, fcntl(3, F_GETFL) | O_NONBLOCK);
  struct pollfd polls[MOST_CONNS + 1];
  bool was_up = false;
  for (;;) {
    int n = 0;
    bool waiting = false;
    polls[n++] = (struct pollfd){ .fd = 3, .events = POLLIN };
    for (int i = 0; i < nconns; i++) {
      struct conn *c = conns[i];
      short ev = 0;
      if (!c->closing && (c->kind != STREAM || c->tx_len < TX_HELD)) ev |= POLLIN;
      if (c->out_at < c->out_len) ev |= POLLOUT;
      if (c->state == WAITING || (c->kind == ECHO && c->state == OPEN)) waiting = true;
      polls[n++] = (struct pollfd){ .fd = c->fd, .events = ev };
    }
    u32_t sleep = sys_timeouts_sleeptime();
    int timeout = waiting ? 20 : sleep == SYS_TIMEOUTS_SLEEPTIME_INFINITE ? -1 : (int)(sleep > 1000 ? 1000 : sleep);
    if (poll(polls, (nfds_t)n, timeout) < 0 && errno != EINTR) { perror("tunneld: poll"); return 1; }
    if (polls[0].revents & POLLIN) {
      int fd;
      while ((fd = accept(3, NULL, NULL)) >= 0) {
        struct conn *c = calloc(1, sizeof *c);
        if (!c || nconns == MOST_CONNS) { free(c); close(fd); continue; }
        fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
        c->fd = fd;
        conns[nconns++] = c;
      }
    }
    for (int i = 1; i < n; i++) {
      struct conn *c = conns[i - 1];
      if (polls[i].revents & (POLLIN | POLLHUP | POLLERR)) {
        if (!take(c)) c->dead = true;
      }
    }
    sys_check_timeouts();
    struct wireguard_peer *w = the_peer();
    if (w && unanswered_since && since(unanswered_since) >= UNANSWERED_MS) {
      w->send_handshake = true;
      unanswered_since = 0;
    }
    if (w && owed_since && since(owed_since) >= KEEPALIVE_TIMEOUT * 1000) {
      owed_since = 0;
      wireguardif_keepalive(&wg, peer);
    }
    if (listener) {
      uint64_t t = now_us();
      for (int i = 0; i < MOST_ARRIVALS; i++) if (arrivals[i].pcb && t > arrivals[i].deadline) turn_away(&arrivals[i]);
    }
    /* Those waiting for the first handshake go on once it is made, or fail when their time is up; echoes not answered in time fail. */
    bool up = tunnel_up();
    uint64_t now = now_us();
    /* (Told unasked when it comes up or goes down: the module refuses at once while it is down, until it is up again.) */
    if (control && up != was_up) {
      was_up = up;
      status(control);
    }
    for (int i = 0; i < nconns; i++) {
      struct conn *c = conns[i];
      if (c->dead || c->closing) continue;
      if (c->state == WAITING && up) opened(c);
      else if (c->state == WAITING && now > c->deadline) fail(c, "timed-out", "no handshake with the tunnel's peer (is its endpoint reachable through the relay, and are the keys right?)");
      else if (c->kind == ECHO && c->state == OPEN && now > c->deadline) fail(c, "timed-out", "");
    }
    for (int i = 0; i < nconns; i++) drain(conns[i]);
    for (int i = 0; i < nconns;) {
      if (conns[i]->dead) {
        struct conn *c = conns[i];
        conns[i] = conns[--nconns];
        finish(c);
      } else i++;
    }
  }
}
