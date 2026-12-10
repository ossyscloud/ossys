// node:http2, its constants only: libraries name them at load (npm's sigstore client does) though they
// speak HTTP/1.1 in the end. Connecting and serving say HTTP/2 is not here.
import { nodeError } from "../errors.ts";
import { STATUS_CODES } from "./http.ts";

const HEADERS = ["status", "method", "authority", "scheme", "path", "protocol", "accept-charset", "accept-encoding", "accept-language", "accept-ranges", "accept", "access-control-allow-credentials", "access-control-allow-headers", "access-control-allow-methods", "access-control-allow-origin", "access-control-expose-headers", "access-control-max-age", "access-control-request-headers", "access-control-request-method", "age", "allow", "authorization", "cache-control", "connection", "content-disposition", "content-encoding", "content-language", "content-length", "content-location", "content-md5", "content-range", "content-type", "cookie", "date", "dnt", "etag", "expect", "expires", "forwarded", "from", "host", "if-match", "if-modified-since", "if-none-match", "if-range", "if-unmodified-since", "last-modified", "link", "location", "max-forwards", "prefer", "priority", "proxy-authenticate", "proxy-authorization", "range", "referer", "refresh", "retry-after", "server", "set-cookie", "strict-transport-security", "trailer", "transfer-encoding", "te", "tk", "upgrade-insecure-requests", "upgrade", "user-agent", "vary", "via", "warning", "www-authenticate", "x-content-type-options", "x-frame-options", "http2-settings", "x-xss-protection", "alt-svc", "content-security-policy", "early-data", "expect-ct", "origin", "purpose", "timing-allow-origin", "x-forwarded-for"];
const PSEUDO = new Set(["status", "method", "authority", "scheme", "path", "protocol"]);
const METHODS = ["ACL", "BASELINE-CONTROL", "BIND", "CHECKIN", "CHECKOUT", "CONNECT", "COPY", "DELETE", "GET", "HEAD", "LABEL", "LINK", "LOCK", "MERGE", "MKACTIVITY", "MKCALENDAR", "MKCOL", "MKREDIRECTREF", "MKWORKSPACE", "MOVE", "OPTIONS", "ORDERPATCH", "PATCH", "POST", "PRI", "PROPFIND", "PROPPATCH", "PUT", "REBIND", "REPORT", "SEARCH", "TRACE", "UNBIND", "UNCHECKOUT", "UNLINK", "UNLOCK", "UPDATE", "UPDATEREDIRECTREF", "VERSION-CONTROL"];
const ERRORS = ["NO_ERROR", "PROTOCOL_ERROR", "INTERNAL_ERROR", "FLOW_CONTROL_ERROR", "SETTINGS_TIMEOUT", "STREAM_CLOSED", "FRAME_SIZE_ERROR", "REFUSED_STREAM", "CANCEL", "COMPRESSION_ERROR", "CONNECT_ERROR", "ENHANCE_YOUR_CALM", "INADEQUATE_SECURITY", "HTTP_1_1_REQUIRED"];

/** HTTP_STATUS_ names as Node has them, from the reason phrases (`Not Found` is HTTP_STATUS_NOT_FOUND). */
const statusName = (text: string) => text.toUpperCase().replace(/['()]/g, "").replace(/[^A-Z0-9]+/g, "_").replace(/_$/, "");

export function makeHttp2(): Record<string, unknown> {
  const constants: Record<string, number | string> = {};
  ERRORS.forEach((e, i) => { constants[`NGHTTP2_${e}`] = i; });
  Object.assign(constants, { NGHTTP2_SESSION_SERVER: 0, NGHTTP2_SESSION_CLIENT: 1, NGHTTP2_DEFAULT_WEIGHT: 16, NGHTTP2_FLAG_NONE: 0, NGHTTP2_FLAG_END_STREAM: 1, NGHTTP2_FLAG_END_HEADERS: 4, NGHTTP2_FLAG_ACK: 1, NGHTTP2_FLAG_PADDED: 8, NGHTTP2_FLAG_PRIORITY: 32, DEFAULT_SETTINGS_HEADER_TABLE_SIZE: 4096, DEFAULT_SETTINGS_ENABLE_PUSH: 1, DEFAULT_SETTINGS_MAX_CONCURRENT_STREAMS: 0xffffffff, DEFAULT_SETTINGS_INITIAL_WINDOW_SIZE: 65535, DEFAULT_SETTINGS_MAX_FRAME_SIZE: 16384, DEFAULT_SETTINGS_MAX_HEADER_LIST_SIZE: 65535, DEFAULT_SETTINGS_ENABLE_CONNECT_PROTOCOL: 0, MAX_MAX_FRAME_SIZE: 16777215, MIN_MAX_FRAME_SIZE: 16384, MAX_INITIAL_WINDOW_SIZE: 2147483647, NGHTTP2_SETTINGS_HEADER_TABLE_SIZE: 1, NGHTTP2_SETTINGS_ENABLE_PUSH: 2, NGHTTP2_SETTINGS_MAX_CONCURRENT_STREAMS: 3, NGHTTP2_SETTINGS_INITIAL_WINDOW_SIZE: 4, NGHTTP2_SETTINGS_MAX_FRAME_SIZE: 5, NGHTTP2_SETTINGS_MAX_HEADER_LIST_SIZE: 6, NGHTTP2_SETTINGS_ENABLE_CONNECT_PROTOCOL: 8, PADDING_STRATEGY_NONE: 0, PADDING_STRATEGY_ALIGNED: 1, PADDING_STRATEGY_MAX: 2, PADDING_STRATEGY_CALLBACK: 1 });
  for (const h of HEADERS) constants[`HTTP2_HEADER_${h.toUpperCase().replace(/-/g, "_")}`] = PSEUDO.has(h) ? `:${h}` : h;
  for (const m of METHODS) constants[`HTTP2_METHOD_${m.replace(/-/g, "_")}`] = m;
  for (const [code, text] of Object.entries(STATUS_CODES)) constants[`HTTP_STATUS_${statusName(text)}`] = Number(code);
  const no = (): never => { throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "HTTP/2 is not available in OSSys's Node: its http and https speak HTTP/1.1"); };
  return {
    constants, connect: no, createServer: no, createSecureServer: no, performServerHandshake: no,
    getDefaultSettings: () => ({ headerTableSize: 4096, enablePush: true, initialWindowSize: 65535, maxFrameSize: 16384, maxConcurrentStreams: 4294967295, maxHeaderListSize: 65535, maxHeaderSize: 65535, enableConnectProtocol: false }),
    getPackedSettings: () => new Uint8Array(0), getUnpackedSettings: () => ({}),
    sensitiveHeaders: Symbol("nodejs.http2.sensitiveHeaders"),
  };
}
