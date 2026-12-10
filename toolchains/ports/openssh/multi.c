/*
 * OSSys: OpenSSH's client tools as one program, which is the tool it is started as (ssh when the name is
 * none of the others). Each tool's main file was compiled with its main renamed (build.sh).
 *
 * cleanup_exit, which fatal() calls, is ssh's (clientloop.c), scp's or ssh-agent's own for those three,
 * and for the others libssh's default, _exit.
 */
#include <string.h>
#include <unistd.h>

int ssh_main(int, char **);
int scp_main(int, char **);
int sftp_main(int, char **);
int ssh_add_main(int, char **);
int ssh_agent_main(int, char **);
int ssh_keygen_main(int, char **);
int ssh_keyscan_main(int, char **);
void ssh_cleanup_exit(int) __attribute__((noreturn));
void scp_cleanup_exit(int) __attribute__((noreturn));
void ssh_agent_cleanup_exit(int) __attribute__((noreturn));

static void (*cleanup)(int) __attribute__((noreturn));

void
cleanup_exit(int i)
{
	if (cleanup != NULL)
		cleanup(i);
	_exit(i);
}

int
main(int argc, char **argv)
{
	const char *name = argc > 0 && argv[0] != NULL ? argv[0] : "ssh";
	const char *slash = strrchr(name, '/');

	if (slash != NULL)
		name = slash + 1;
	if (strcmp(name, "scp") == 0) {
		cleanup = scp_cleanup_exit;
		return scp_main(argc, argv);
	}
	if (strcmp(name, "sftp") == 0)
		return sftp_main(argc, argv);
	if (strcmp(name, "ssh-add") == 0)
		return ssh_add_main(argc, argv);
	if (strcmp(name, "ssh-agent") == 0) {
		cleanup = ssh_agent_cleanup_exit;
		return ssh_agent_main(argc, argv);
	}
	if (strcmp(name, "ssh-keygen") == 0)
		return ssh_keygen_main(argc, argv);
	if (strcmp(name, "ssh-keyscan") == 0)
		return ssh_keyscan_main(argc, argv);
	cleanup = ssh_cleanup_exit;
	return ssh_main(argc, argv);
}
