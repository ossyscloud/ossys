// Node's errors: system errors (`ENOENT: no such file or directory, open 'x'`, with code, errno, syscall, path) and
// its own coded ones (`TypeError [ERR_INVALID_ARG_TYPE]: ...`).
import type { FsErrno } from "../../abi/src/process.ts";

/** Linux's error numbers by code, as `os.constants.errno` has them, with what libuv says of each. */
export const ERRNO: Readonly<Record<string, [number, string]>> = {
  EPERM: [1, "operation not permitted"], ENOENT: [2, "no such file or directory"], ESRCH: [3, "no such process"], EINTR: [4, "interrupted system call"],
  EIO: [5, "i/o error"], ENXIO: [6, "no such device or address"], E2BIG: [7, "argument list too long"], ENOEXEC: [8, "exec format error"],
  EBADF: [9, "bad file descriptor"], ECHILD: [10, "no child processes"], EAGAIN: [11, "resource temporarily unavailable"], ENOMEM: [12, "not enough memory"],
  EACCES: [13, "permission denied"], EFAULT: [14, "bad address in system call argument"], EBUSY: [16, "resource busy or locked"], EEXIST: [17, "file already exists"],
  EXDEV: [18, "cross-device link not permitted"], ENODEV: [19, "no such device"], ENOTDIR: [20, "not a directory"], EISDIR: [21, "illegal operation on a directory"],
  EINVAL: [22, "invalid argument"], ENFILE: [23, "file table overflow"], EMFILE: [24, "too many open files"], ENOTTY: [25, "inappropriate ioctl for device"],
  ETXTBSY: [26, "text file is busy"], EFBIG: [27, "file too large"], ENOSPC: [28, "no space left on device"], ESPIPE: [29, "invalid seek"],
  EROFS: [30, "read-only file system"], EMLINK: [31, "too many links"], EPIPE: [32, "broken pipe"], ERANGE: [34, "result too large"],
  ENAMETOOLONG: [36, "name too long"], ENOSYS: [38, "function not implemented"], ENOTEMPTY: [39, "directory not empty"], ELOOP: [40, "too many symbolic links encountered"],
  ENOTSUP: [95, "operation not supported on socket"], EADDRINUSE: [98, "address already in use"], ECONNRESET: [104, "connection reset by peer"],
  ETIMEDOUT: [110, "connection timed out"], ECONNREFUSED: [111, "connection refused"], ECANCELED: [125, "operation canceled"],
};

/** FileSwitch's error names, as Linux's codes. */
const FS: Record<FsErrno, string> = {
  access: "EACCES", again: "EAGAIN", badf: "EBADF", busy: "EBUSY", exist: "EEXIST", intr: "EINTR", inval: "EINVAL", io: "EIO",
  isdir: "EISDIR", noent: "ENOENT", nospc: "ENOSPC", nosys: "ENOSYS", notdir: "ENOTDIR", notempty: "ENOTEMPTY", notsup: "ENOTSUP",
  notty: "ENOTTY", perm: "EPERM", pipe: "EPIPE", rofs: "EROFS", spipe: "ESPIPE", xdev: "EXDEV", nxio: "ENXIO", loop: "ELOOP", link: "ELOOP",
} as Record<FsErrno, string>;

export interface SystemError extends Error { code: string; errno: number; syscall: string; path?: string; dest?: string }

/** The error Node throws for `code` (an errno name such as "ENOENT", or FileSwitch's "noent") from `syscall` on `path` (and `dest`). */
export function sysError(code: string, syscall: string, path?: string, dest?: string): SystemError {
  const name = FS[code as FsErrno] ?? code;
  const [n, text] = ERRNO[name] ?? [5, "i/o error"];
  const e = new Error(`${name}: ${text}, ${syscall}${path !== undefined ? ` '${path}'` : ""}${dest !== undefined ? ` -> '${dest}'` : ""}`) as SystemError;
  e.errno = -n;
  e.code = name;
  e.syscall = syscall;
  if (path !== undefined) e.path = path;
  if (dest !== undefined) e.dest = dest;
  return e;
}

/** An error of Node's own, with its code shown in the stack's first line as Node shows it (`TypeError [ERR_X]: ...`). */
export function nodeError(code: string, message: string, Ctor: ErrorConstructor = Error): Error & { code: string } {
  const e = new Ctor(message) as Error & { code: string };
  const name = e.name;
  // The name with the code is in place while the stack is taken, then put back, as Node does.
  Object.defineProperty(e, "name", { value: `${name} [${code}]`, configurable: true, writable: true, enumerable: false });
  void e.stack;
  delete (e as { name?: string }).name;
  Object.defineProperty(e, "code", { value: code, configurable: true, writable: true, enumerable: true });
  return e;
}

/** ERR_INVALID_ARG_TYPE, for an argument that is not what it must be. */
export function argType(name: string, expected: string, actual: unknown): Error {
  return nodeError("ERR_INVALID_ARG_TYPE", `The "${name}" argument must be ${expected}. Received ${received(actual)}`, TypeError);
}
export function argValue(name: string, value: unknown, reason = "is invalid"): Error {
  return nodeError("ERR_INVALID_ARG_VALUE", `The argument '${name}' ${reason}. Received ${received(value)}`, TypeError);
}
export function outOfRange(name: string, range: string, value: unknown): Error {
  return nodeError("ERR_OUT_OF_RANGE", `The value of "${name}" is out of range. It must be ${range}. Received ${received(value)}`, RangeError);
}

/** How Node names a value it was given in an error message. */
export function received(v: unknown): string {
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  if (typeof v === "function") return `function ${(v as { name?: string }).name || "(anonymous)"}`;
  if (typeof v === "object") {
    const ctor = (v as { constructor?: { name?: string } }).constructor?.name;
    return ctor ? `an instance of ${ctor}` : "[Object: null prototype]";
  }
  let shown = typeof v === "string" ? `'${v.length > 28 ? `${v.slice(0, 25)}...` : v}'` : typeof v === "bigint" ? `${v}n` : String(v);
  if (typeof v === "symbol") shown = v.toString();
  return `type ${typeof v} (${shown})`;
}
