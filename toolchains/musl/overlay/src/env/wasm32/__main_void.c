/* ossys: clang names a two-argument main `__main_argc_argv` and calls a no-argument one
   through `__main_void`; a main with the environment as a third argument keeps the name `main`.
   This weak version serves the last two: the two-argument one if the program has it, else the
   three-argument one, given the environment (which is `environ` when main is called). */
extern int __ossys_argc;
extern char **__ossys_argv;
extern char **__environ;
__attribute__((weak)) int __main_argc_argv(int, char **);
__attribute__((weak)) int __ossys_main_envp(int, char **, char **) __asm__("main");

__attribute__((weak)) int __main_void(void)
{
	if (__main_argc_argv) return __main_argc_argv(__ossys_argc, __ossys_argv);
	return __ossys_main_envp(__ossys_argc, __ossys_argv, __environ);
}
