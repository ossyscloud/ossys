// What the git tests share: the files a stack needs to run git.
import { existsSync, readFileSync } from "node:fs";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
export const GIT_NAMES = ["git", "git-upload-pack", "git-receive-pack", "git-upload-archive"];

/** The files a git test needs: shell, coreutils, grep, git and its system configuration. */
export function gitFiles(): Record<string, URL> {
  const files: Record<string, URL> = {};
  for (const name of ["bash", "sh", "grep", ...GIT_NAMES]) files[`bin/${name}`] = new URL(`bin/${name}`, out);
  for (const name of readFileSync(new URL("coreutils.names", out), "utf8").split("\n").filter(Boolean)) files[`bin/${name}`] = new URL("bin/coreutils", out);
  // Remote helpers, if the git port was built with libcurl; the ssh client and the network files for names.
  for (const name of ["git-remote-http", "git-remote-https"]) if (existsSync(new URL(`bin/${name}`, out))) files[`bin/${name}`] = new URL(`bin/${name}`, out);
  for (const name of ["ssh", "ssh-keygen", "sed"]) if (existsSync(new URL(`bin/${name}`, out))) files[`bin/${name}`] = new URL(`bin/${name}`, out);
  for (const name of ["resolv.conf", "hosts", "services"]) files[`etc/${name}`] = new URL(`../../image/root/etc/${name}`, import.meta.url);
  if (existsSync(new URL("etc/ssl/certs/ca-certificates.crt", out))) files["etc/ssl/certs/ca-certificates.crt"] = new URL("etc/ssl/certs/ca-certificates.crt", out);
  files["bin/git-ssh"] = new URL("../../image/root/bin/git-ssh", import.meta.url);
  files["etc/gitconfig"] = new URL("../../image/root/etc/gitconfig", import.meta.url);
  files["etc/passwd"] = new URL("../../image/root/etc/passwd", import.meta.url);
  files["etc/group"] = new URL("../../image/root/etc/group", import.meta.url);
  return files;
}
