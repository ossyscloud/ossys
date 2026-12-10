/* Included first in every source file of the programs that make up the multi-call binary xclients
 * (build.sh beside this file), compiled with -DX11_APP=<program>. Each program's main and every global it
 * shares a name with another of them (the dsimple.c helpers that xwininfo, xprop and xwd each carry, and
 * a few common names) get the program's name in front, so that all of them link into one binary. The
 * list was found by comparing the defined symbols of the programs' objects; a clash not listed here
 * makes the link fail, never a wrong binary. Renaming a name everywhere, struct members included, keeps
 * each program consistent with itself; no library is compiled with this. */
#define X11_APP_JOIN2(a, b) a##_##b
#define X11_APP_JOIN(a, b) X11_APP_JOIN2(a, b)
#define main X11_APP_JOIN(X11_APP, main)
#define Close_Display X11_APP_JOIN(X11_APP, Close_Display)
#define Fatal_Error X11_APP_JOIN(X11_APP, Fatal_Error)
#define Find_Client X11_APP_JOIN(X11_APP, Find_Client)
#define Get_Display_Name X11_APP_JOIN(X11_APP, Get_Display_Name)
#define Open_Display X11_APP_JOIN(X11_APP, Open_Display)
#define Select_Window X11_APP_JOIN(X11_APP, Select_Window)
#define Select_Window_Args X11_APP_JOIN(X11_APP, Select_Window_Args)
#define Setup_Display_And_Screen X11_APP_JOIN(X11_APP, Setup_Display_And_Screen)
#define Window_With_Name X11_APP_JOIN(X11_APP, Window_With_Name)
#define ProgramName X11_APP_JOIN(X11_APP, ProgramName)
#define program_name X11_APP_JOIN(X11_APP, program_name)
#define usage X11_APP_JOIN(X11_APP, usage)
#define dpy X11_APP_JOIN(X11_APP, dpy)
#define screen X11_APP_JOIN(X11_APP, screen)
