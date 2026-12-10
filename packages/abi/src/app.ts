// An application's own programs find their directory in APP.

/** The names of an application's own programs. */
const OWN = new Set(["!Run", "!RunImage", "!Boot"]);

/**
 * The application a program belongs to, from the program's real path: the directory of a !Run,
 * !RunImage or !Boot that lies directly in a directory whose name is "!" and more
 * ("/apps/!Edit/!Run" is "/apps/!Edit"); null for any other program. Whoever runs such a program,
 * as a script or compiled, gives it APP with this value in place of any it inherited: execve and
 * posix_spawn (the POSIX personality) and a start by path (the kernel). They ask for the real path
 * only of a script or of a program so named, so nothing else pays for it.
 */
export function applicationDirectory(path: string): string | null {
  const cut = path.lastIndexOf("/");
  const dir = path.slice(0, Math.max(0, cut));
  const name = dir.slice(dir.lastIndexOf("/") + 1);
  return path.startsWith("/") && cut > 0 && OWN.has(path.slice(cut + 1)) && name.length > 1 && name.startsWith("!") ? dir : null;
}
