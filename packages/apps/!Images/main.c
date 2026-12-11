/*
 * Images: OSSys's picture viewer.
 *
 *     images [file]
 *
 * Shows a picture file as well as the screen can: drawn at the screen's own pixels (on a dense screen
 * the window holds that many more pixels than its size on the desktop, SDL's high-density model), and
 * made smaller or larger by filters that keep its detail, not by leaving pixels out or doubling them.
 * It changes nothing: Paint edits pictures (Edit in Paint on the menu hands the file over).
 *
 * Files: PNG, JPEG (turned as its Exif orientation says), GIF (animated ones play), BMP, ICO, TGA, PCX,
 * PNM, QOI, XPM, LBM and XCF, read by SDL_image; anything it cannot read (WebP, TIFF...) is asked of
 * /usr/bin/ffmpeg, if that is there, as Paint does. A picture is kept whole in memory, four bytes to a
 * pixel, so at most 64 million pixels.
 *
 * The view: the picture fits the window (Fit window, the default: the whole picture as large as the
 * window allows, and again when the window is resized), or is at a zoom chosen: the wheel zooms about
 * the pointer, + and - about the middle, 1 is the actual size (a pixel of the picture to a pixel of
 * the desktop), F fits again. Where the picture is larger than the window, dragging with select moves
 * it, and so do the arrow keys. R and L turn it a quarter (the file is not changed). Page Down or
 * Space and Page Up or Backspace (and Right and Left while the picture fits) show the next and the
 * previous picture of the file's directory, in name order; Home and End the first and the last. The
 * menu button has all of these, and Open with a field for a path; a file dropped on the window is
 * opened too. Q quits.
 *
 * Thumbnails:  images -t <size> <picture> <to> [<picture> <to>]...  writes each picture, made to fit a square
 * of that many pixels (never larger than it is), as a JPEG file (written beside its name and renamed, so a
 * file there is whole). No window. The Filer runs it for pictures too large to show as they are; a picture
 * that cannot be read is left out, and its status is then 1.
 *
 * Drawing. The picture is kept premultiplied (colour times alpha), so that filters do not bring colour
 * out of clear pixels. Made smaller, it is averaged: halved copies are made as wanted (each pixel the
 * mean of four), and the one nearest above the size wanted is averaged down the rest of the way by the
 * area each pixel covers. Made larger, it is interpolated (Catmull-Rom, a cubic through four pixels each
 * way) up to eight times, and beyond that its pixels are shown as squares, to be looked at. Only the part
 * in view is made. A picture with clear parts is shown on a chequered ground.
 */
#include <SDL.h>
#include <SDL_image.h>
#include <SDL_ossys.h>

#include <dirent.h>
#include <fcntl.h>
#include <signal.h>
#include <limits.h>
#include <math.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

#define MOST_PIXELS (64u << 20)
#define MIPS 16
#define FFMPEG "/usr/bin/ffmpeg"

/* A picture, or a frame of one: premultiplied, a pixel 0xAARRGGBB. */
typedef struct { int w, h; Uint32 *px; } Pic;

static SDL_Window *window;
static float density = 1;          /* the window's pixels to each of the desktop's */
static int win_w, win_h;           /* the window, in its own pixels */

static Pic *frames;                /* the picture's frames (one unless it is animated) */
static int *delays;                /* how long each is shown, in milliseconds */
static int frame_count, frame_at;
static Uint32 frame_due;
static Pic mips[MIPS];             /* halved copies of the frame shown: mips[k] is 1/2^(k+1) the size */
static int mips_of = -1;           /* the frame they are of */

static char path[PATH_MAX];        /* the file shown; "" none */
static char **files;               /* the pictures of its directory, in order */
static int file_count, file_at;

static double zoom = 1;            /* the desktop's pixels to each of the picture's */
static int fitting = 1;            /* the zoom follows the window's size */
static double pan_x, pan_y;        /* the window's pixel at its top left, in the drawn picture's pixels */
static int dirty, closing;
static int mouse_x, mouse_y, dragging;
static char *wanted;

static const double ZOOMS[] = { 0.02, 0.03, 0.05, 0.07, 0.1, 0.15, 0.2, 0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32 };
static const char *const KINDS[] = { "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tga", "pcx", "pnm", "ppm", "pgm", "pbm", "qoi", "xpm", "lbm", "xcf", "tif", "tiff", NULL };

static void set_title(const char *text) { SDL_SetWindowTitle(window, text); }

/* ---- Pictures ---- */

static void free_frames(void)
{
	for (int i = 0; i < frame_count; i++)
		free(frames[i].px);
	free(frames);
	free(delays);
	frames = NULL;
	delays = NULL;
	frame_count = frame_at = 0;
	for (int k = 0; k < MIPS; k++)
	{
		free(mips[k].px);
		mips[k].px = NULL;
	}
	mips_of = -1;
}

/* A surface's pixels as a frame, premultiplied; 0 if there is no room. */
static int take(SDL_Surface *from, Pic *to)
{
	SDL_Surface *s = SDL_ConvertSurfaceFormat(from, SDL_PIXELFORMAT_ARGB8888, 0);
	if (!s)
		return 0;
	to->w = s->w;
	to->h = s->h;
	to->px = malloc((size_t)s->w * s->h * 4);
	if (to->px)
		for (int y = 0; y < s->h; y++)
		{
			const Uint32 *in = (const Uint32 *)((const Uint8 *)s->pixels + (size_t)y * s->pitch);
			Uint32 *out = to->px + (size_t)y * s->w;
			for (int x = 0; x < s->w; x++)
			{
				Uint32 p = in[x], a = p >> 24;
				if (a == 255)
					out[x] = p;
				else
				{
					Uint32 r = ((p >> 16 & 255) * a + 127) / 255, g = ((p >> 8 & 255) * a + 127) / 255, b = ((p & 255) * a + 127) / 255;
					out[x] = a << 24 | r << 16 | g << 8 | b;
				}
			}
		}
	SDL_FreeSurface(s);
	return to->px != NULL;
}

/* Turned a quarter clockwise, or mirrored left to right. */
static int turn(Pic *p)
{
	Uint32 *to = malloc((size_t)p->w * p->h * 4);
	if (!to)
		return 0;
	for (int y = 0; y < p->h; y++)
		for (int x = 0; x < p->w; x++)
			to[(size_t)x * p->h + (p->h - 1 - y)] = p->px[(size_t)y * p->w + x];
	free(p->px);
	p->px = to;
	int w = p->w;
	p->w = p->h;
	p->h = w;
	return 1;
}

static void mirror(Pic *p)
{
	for (int y = 0; y < p->h; y++)
	{
		Uint32 *row = p->px + (size_t)y * p->w;
		for (int x = 0; x < p->w / 2; x++)
		{
			Uint32 t = row[x];
			row[x] = row[p->w - 1 - x];
			row[p->w - 1 - x] = t;
		}
	}
}

/* A JPEG's Exif orientation (1 to 8; 1 if it says none). */
static int orientation(const char *file)
{
	unsigned char b[65536];
	FILE *f = fopen(file, "rb");
	size_t n = f ? fread(b, 1, sizeof b, f) : 0, at = 2;
	if (f)
		fclose(f);
	if (n < 4 || b[0] != 0xff || b[1] != 0xd8)
		return 1;
	while (at + 4 <= n && b[at] == 0xff)
	{
		size_t len = (size_t)b[at + 2] << 8 | b[at + 3], t = at + 10;
		if (b[at + 1] == 0xe1 && at + 2 + len <= n && len >= 16 && !memcmp(b + at + 4, "Exif\0\0", 6))
		{
			int little = b[t] == 'I';
#define U16(o) (little ? b[o] | b[(o) + 1] << 8 : b[o] << 8 | b[(o) + 1])
#define U32(o) (little ? (Uint32)U16(o) | (Uint32)U16((o) + 2) << 16 : (Uint32)U16(o) << 16 | (Uint32)U16((o) + 2))
			size_t end = at + 2 + len, dir = t + U32(t + 4);
			if (dir + 2 > end)
				return 1;
			int count = U16(dir);
			for (int i = 0; i < count && dir + 2 + (size_t)(i + 1) * 12 <= end; i++)
			{
				size_t e = dir + 2 + (size_t)i * 12;
				if (U16(e) == 0x0112)
				{
					int v = U16(e + 8);
					return v >= 1 && v <= 8 ? v : 1;
				}
			}
#undef U16
#undef U32
			return 1;
		}
		if (b[at + 1] == 0xda)
			break;
		at += 2 + len;
	}
	return 1;
}

/* The file as ffmpeg reads it (a PAM of red, green, blue and alpha on a pipe); NULL if it cannot. */
static SDL_Surface *by_ffmpeg(const char *file)
{
	char name[PATH_MAX + 8];
	int fd[2];
	pid_t pid;
	posix_spawn_file_actions_t acts;
	if (access(FFMPEG, X_OK) != 0 || pipe(fd) != 0)
		return NULL;
	snprintf(name, sizeof name, "file:%s", file);
	char *argv[] = { FFMPEG, "-v", "error", "-nostdin", "-i", name, "-frames:v", "1", "-f", "image2pipe", "-c:v", "pam", "-pix_fmt", "rgba", "-", NULL };
	posix_spawn_file_actions_init(&acts);
	posix_spawn_file_actions_adddup2(&acts, fd[1], 1);
	posix_spawn_file_actions_addopen(&acts, 2, "/dev/null", O_WRONLY, 0);
	posix_spawn_file_actions_addclose(&acts, fd[0]);
	int r = posix_spawn(&pid, FFMPEG, &acts, NULL, argv, environ);
	posix_spawn_file_actions_destroy(&acts);
	close(fd[1]);
	if (r != 0)
	{
		close(fd[0]);
		return NULL;
	}
	size_t got = 0, room = 1 << 20;
	Uint8 *data = malloc(room);
	while (data)
	{
		if (got == room)
		{
			Uint8 *more = room < (size_t)MOST_PIXELS * 4 + 4096 ? realloc(data, room *= 2) : NULL;
			if (!more)
			{
				free(data);
				data = NULL;
				kill(pid, SIGKILL);
				break;
			}
			data = more;
		}
		ssize_t n = read(fd[0], data + got, room - got);
		if (n <= 0)
			break;
		got += (size_t)n;
	}
	close(fd[0]);
	waitpid(pid, NULL, 0);
	SDL_Surface *s = NULL;
	int w = 0, h = 0, depth = 0;
	char *end = data && got > 16 && !memcmp(data, "P7\n", 3) ? memmem(data, got < 4096 ? got : 4096, "ENDHDR\n", 7) : NULL;
	if (end)
	{
		*end = 0;
		const char *at;
		if ((at = strstr((char *)data, "WIDTH ")))
			w = atoi(at + 6);
		if ((at = strstr((char *)data, "HEIGHT ")))
			h = atoi(at + 7);
		if ((at = strstr((char *)data, "DEPTH ")))
			depth = atoi(at + 6);
		const Uint8 *pixels = (const Uint8 *)end + 7;
		if (w > 0 && h > 0 && depth == 4 && (Uint64)w * h <= MOST_PIXELS && got >= (size_t)(pixels - data) + (size_t)w * h * 4 &&
		    (s = SDL_CreateRGBSurfaceWithFormat(0, w, h, 32, SDL_PIXELFORMAT_RGBA32)))
			for (int y = 0; y < h; y++)
				memcpy((Uint8 *)s->pixels + (size_t)y * s->pitch, pixels + (size_t)y * w * 4, (size_t)w * 4);
	}
	free(data);
	return s;
}

/* A picture file's width and height where its first bytes say them (PNG, GIF, JPEG), to refuse one too
   large before it is read. */
static int too_large(const char *file)
{
	unsigned char b[65536];
	FILE *f = fopen(file, "rb");
	size_t n = f ? fread(b, 1, sizeof b, f) : 0;
	Uint64 w = 0, h = 0;
	if (f)
		fclose(f);
	if (n >= 24 && !memcmp(b, "\x89PNG\r\n\x1a\n", 8))
	{
		w = (Uint64)b[16] << 24 | b[17] << 16 | b[18] << 8 | b[19];
		h = (Uint64)b[20] << 24 | b[21] << 16 | b[22] << 8 | b[23];
	}
	else if (n >= 10 && !memcmp(b, "GIF8", 4))
	{
		w = b[6] | b[7] << 8;
		h = b[8] | b[9] << 8;
	}
	else if (n >= 4 && b[0] == 0xff && b[1] == 0xd8)
		for (size_t at = 2; at + 9 < n && b[at] == 0xff; at += 2 + ((size_t)b[at + 2] << 8 | b[at + 3]))
			if (b[at + 1] >= 0xc0 && b[at + 1] <= 0xcf && b[at + 1] != 0xc4 && b[at + 1] != 0xc8 && b[at + 1] != 0xcc)
			{
				h = b[at + 5] << 8 | b[at + 6];
				w = b[at + 7] << 8 | b[at + 8];
				break;
			}
	return w * h > MOST_PIXELS;
}

/* Reads the file into frames. NULL, or why not. */
static const char *load(const char *file)
{
	const char *dot = strrchr(file, '.');
	IMG_Animation *anim = NULL;
	SDL_Surface *one = NULL;
	free_frames();
	if (too_large(file))
		return "it is too large (more than 64 million pixels)";
	if (dot && !strcasecmp(dot, ".gif"))
		anim = IMG_LoadAnimation(file);
	if (anim && anim->count > 1 && (Uint64)anim->w * anim->h * anim->count <= MOST_PIXELS)
	{
		frames = calloc((size_t)anim->count, sizeof *frames);
		delays = calloc((size_t)anim->count, sizeof *delays);
		for (int i = 0; frames && delays && i < anim->count; i++)
		{
			if (!take(anim->frames[i], &frames[i]))
				break;
			delays[i] = anim->delays[i] < 20 ? 100 : anim->delays[i];
			frame_count++;
		}
		IMG_FreeAnimation(anim);
		if (frame_count)
		{
			frame_due = SDL_GetTicks() + (Uint32)delays[0];
			return NULL;
		}
		free_frames();
		return "there is not the memory for it";
	}
	if (anim)
		IMG_FreeAnimation(anim);
	one = IMG_Load(file);
	if (!one)
		one = by_ffmpeg(file);
	if (!one)
		return "it is not a picture, or not of a kind Images knows";
	if ((Uint64)one->w * one->h > MOST_PIXELS)
	{
		SDL_FreeSurface(one);
		return "it is too large (more than 64 million pixels)";
	}
	frames = calloc(1, sizeof *frames);
	delays = calloc(1, sizeof *delays);
	int ok = frames && delays && take(one, &frames[0]);
	SDL_FreeSurface(one);
	if (!ok)
	{
		free_frames();
		return "there is not the memory for it";
	}
	frame_count = 1;
	/* As the camera was held. */
	int o = orientation(file);
	static const signed char quarters[] = { 0, 0, 0, 2, 2, 1, 1, 3, 3 }, mirrored[] = { 0, 0, 1, 0, 1, 1, 0, 1, 0 };
	for (int i = 0; i < quarters[o]; i++)
		turn(&frames[0]);
	if (mirrored[o])
		mirror(&frames[0]);
	return NULL;
}

/* ---- The view ---- */

static const Pic *shown(void) { return frame_count ? &frames[frame_at] : NULL; }

/* The picture as drawn, in the window's pixels. */
static double scale(void) { return zoom * density; }
static int drawn_w(void) { return shown() ? (int)fmax(1, floor(shown()->w * scale() + 0.5)) : 0; }
static int drawn_h(void) { return shown() ? (int)fmax(1, floor(shown()->h * scale() + 0.5)) : 0; }

static void keep_in(void)
{
	double most_x = drawn_w() - win_w, most_y = drawn_h() - win_h;
	pan_x = most_x <= 0 ? most_x / 2 : fmin(fmax(pan_x, 0), most_x);
	pan_y = most_y <= 0 ? most_y / 2 : fmin(fmax(pan_y, 0), most_y);
}

static void retitle(void)
{
	char text[PATH_MAX + 96];
	const char *name = strrchr(path, '/');
	const Pic *p = shown();
	if (!p)
		return;
	snprintf(text, sizeof text, "%s - %d x %d (%d%%)", name ? name + 1 : path, p->w, p->h, (int)(zoom * 100 + 0.5));
	set_title(text);
}

/* The zoom at which the whole picture is as large as the window allows. */
static void fit(void)
{
	const Pic *p = shown();
	if (!p || win_w < 1 || win_h < 1)
		return;
	zoom = fmin((double)win_w / p->w, (double)win_h / p->h) / density;
	zoom = fmin(fmax(zoom, ZOOMS[0] / 4), ZOOMS[SDL_arraysize(ZOOMS) - 1]);
	keep_in();
	retitle();
	dirty = 1;
}

/* A zoom chosen, the picture's point under (x, y) of the window staying there. */
static void zoom_to(double z, int x, int y)
{
	if (!shown())
		return;
	double was = scale(), px = (pan_x + x) / was, py = (pan_y + y) / was;
	fitting = 0;
	zoom = z;
	pan_x = px * scale() - x;
	pan_y = py * scale() - y;
	keep_in();
	retitle();
	dirty = 1;
}

static void zoom_step(int by, int x, int y)
{
	int n = (int)SDL_arraysize(ZOOMS), i;
	if (by > 0)
	{
		for (i = 0; i < n - 1 && ZOOMS[i] <= zoom * 1.001; i++) {}
	}
	else
		for (i = n - 1; i > 0 && ZOOMS[i] >= zoom * 0.999; i--) {}
	zoom_to(ZOOMS[i], x, y);
}

static void rotate(int quarters)
{
	if (!frame_count)
		return;
	for (int f = 0; f < frame_count; f++)
		for (int i = 0; i < quarters; i++)
			turn(&frames[f]);
	mips_of = -1;
	if (fitting)
		fit();
	else
		zoom_to(zoom, win_w / 2, win_h / 2);
}

/* ---- Drawing ---- */

/* The halved copy k of the frame shown (made, with those before it, when first wanted); NULL if there is no room. */
static const Pic *mip(int k)
{
	if (mips_of != frame_at)
	{
		for (int i = 0; i < MIPS; i++)
		{
			free(mips[i].px);
			mips[i].px = NULL;
		}
		mips_of = frame_at;
	}
	for (int i = 0; i <= k; i++)
	{
		const Pic *from = i ? &mips[i - 1] : shown();
		Pic *to = &mips[i];
		if (to->px)
			continue;
		to->w = (from->w + 1) / 2;
		to->h = (from->h + 1) / 2;
		to->px = malloc((size_t)to->w * to->h * 4);
		if (!to->px)
			return NULL;
		for (int y = 0; y < to->h; y++)
		{
			const Uint32 *a = from->px + (size_t)(y * 2) * from->w, *b = y * 2 + 1 < from->h ? a + from->w : a;
			Uint32 *out = to->px + (size_t)y * to->w;
			for (int x = 0; x < to->w; x++)
			{
				int x1 = x * 2 + 1 < from->w ? x * 2 + 1 : x * 2;
				Uint32 p = a[x * 2], q = a[x1], r = b[x * 2], s = b[x1];
				/* (Two channels at a time: the sums of four bytes fit in ten bits.) */
				Uint32 ag = ((p >> 8 & 0xff00ff) + (q >> 8 & 0xff00ff) + (r >> 8 & 0xff00ff) + (s >> 8 & 0xff00ff) + 0x20002) >> 2 & 0xff00ff;
				Uint32 rb = ((p & 0xff00ff) + (q & 0xff00ff) + (r & 0xff00ff) + (s & 0xff00ff) + 0x20002) >> 2 & 0xff00ff;
				out[x] = ag << 8 | rb;
			}
		}
	}
	return &mips[k];
}

/* For each of `n` pixels drawn from `first`, at `to` drawn pixels to each of a source `size` long: the
   source pixels that make it (from[i], count[i] of them, at most 4) and their weights (in 1/4096ths). */
typedef struct { int *from, *count; short *weight; } Taps;

static int make_taps(Taps *t, int first, int n, double to, int size)
{
	t->from = malloc((size_t)n * sizeof(int));
	t->count = malloc((size_t)n * sizeof(int));
	t->weight = malloc((size_t)n * 4 * sizeof(short));
	if (!t->from || !t->count || !t->weight)
		return 0;
	for (int i = 0; i < n; i++)
	{
		double w[4] = { 0, 0, 0, 0 };
		int start, count;
		if (to >= 8)
		{
			/* Squares. */
			start = (int)((first + i + 0.5) / to);
			count = 1;
			w[0] = 1;
		}
		else if (to > 1)
		{
			/* Catmull-Rom through the four pixels round the point. */
			double at = (first + i + 0.5) / to - 0.5, f = at - floor(at);
			start = (int)floor(at) - 1;
			count = 4;
			w[0] = ((-f + 2) * f - 1) * f / 2;
			w[1] = ((3 * f - 5) * f * f + 2) / 2;
			w[2] = ((-3 * f + 4) * f + 1) * f / 2;
			w[3] = (f - 1) * f * f / 2;
		}
		else
		{
			/* The area of each source pixel the drawn one covers (at most two source pixels long, so three touched). */
			double a = (first + i) / to, b = (first + i + 1) / to;
			start = (int)floor(a);
			count = 0;
			for (int s = start; s < b && count < 4; s++, count++)
				w[count] = (fmin(b, s + 1) - fmax(a, s)) / (b - a);
		}
		/* Past an edge, the edge's pixel. */
		int sum = 0, big = 0;
		for (int k = 0; k < count; k++)
		{
			t->weight[i * 4 + k] = (short)lrint(w[k] * 4096);
			sum += t->weight[i * 4 + k];
			if (w[k] > w[big])
				big = k;
		}
		t->weight[i * 4 + big] += (short)(4096 - sum);
		while (start < 0 && count > 1)
		{
			t->weight[i * 4 + 1] += t->weight[i * 4];
			memmove(&t->weight[i * 4], &t->weight[i * 4 + 1], 3 * sizeof(short));
			start++;
			count--;
		}
		while (start + count > size && count > 1)
		{
			t->weight[i * 4 + count - 2] += t->weight[i * 4 + count - 1];
			count--;
		}
		if (start < 0)
			start = 0;
		if (start >= size)
			start = size - 1;
		t->from[i] = start;
		t->count[i] = count;
	}
	return 1;
}

static void free_taps(Taps *t)
{
	free(t->from);
	free(t->count);
	free(t->weight);
}

static inline int byte(int v) { return v < 0 ? 0 : v > 255 ? 255 : v; }

/* The part of the picture in view, into `to` (the window's surface, 32 bits to a pixel), at (ox, oy) there:
   w by h pixels of the drawn picture from (x0, y0). */
static void draw_part(SDL_Surface *to, int ox, int oy, int x0, int y0, int w, int h)
{
	const Pic *src = shown();
	double sx = (double)drawn_w() / src->w, sy = (double)drawn_h() / src->h;
	/* Much smaller: from the halved copy nearest above the size wanted. */
	for (int k = 0; k < MIPS && sx <= 0.5 && sy <= 0.5 && src->w > 1 && src->h > 1; k++)
	{
		const Pic *half = mip(k);
		if (!half)
			break;
		sx = (double)drawn_w() / half->w;
		sy = (double)drawn_h() / half->h;
		src = half;
	}
	Taps across = { 0 }, down = { 0 };
	Uint8 *rows = NULL;
	if (!make_taps(&across, x0, w, sx, src->w) || !make_taps(&down, y0, h, sy, src->h))
		goto done;
	/* Across first: each source row wanted, w pixels long. */
	int top = down.from[0], bottom = down.from[h - 1] + down.count[h - 1];
	rows = malloc((size_t)(bottom - top) * w * 4);
	if (!rows)
		goto done;
	for (int r = top; r < bottom; r++)
	{
		const Uint32 *in = src->px + (size_t)r * src->w;
		Uint8 *out = rows + (size_t)(r - top) * w * 4;
		for (int i = 0; i < w; i++, out += 4)
		{
			const short *wt = &across.weight[i * 4];
			const Uint32 *p = in + across.from[i];
			int n = across.count[i], a = 2048, rr = 2048, g = 2048, b = 2048;
			if (n == 1)
			{
				out[0] = (Uint8)(*p >> 24); out[1] = (Uint8)(*p >> 16); out[2] = (Uint8)(*p >> 8); out[3] = (Uint8)*p;
				continue;
			}
			for (int k = 0; k < n; k++)
			{
				Uint32 v = p[k];
				a += (int)(v >> 24) * wt[k];
				rr += (int)(v >> 16 & 255) * wt[k];
				g += (int)(v >> 8 & 255) * wt[k];
				b += (int)(v & 255) * wt[k];
			}
			out[0] = (Uint8)byte(a >> 12); out[1] = (Uint8)byte(rr >> 12); out[2] = (Uint8)byte(g >> 12); out[3] = (Uint8)byte(b >> 12);
		}
	}
	/* Then down, onto the ground. */
	int cell = (int)(8 * density + 0.5);
	for (int j = 0; j < h; j++)
	{
		Uint32 *out = (Uint32 *)((Uint8 *)to->pixels + (size_t)(oy + j) * to->pitch) + ox;
		const short *wt = &down.weight[j * 4];
		const Uint8 *in = rows + (size_t)(down.from[j] - top) * w * 4;
		int n = down.count[j];
		for (int i = 0; i < w; i++)
		{
			int a = 2048, r = 2048, g = 2048, b = 2048;
			const Uint8 *p = in + (size_t)i * 4;
			for (int k = 0; k < n; k++, p += (size_t)w * 4)
			{
				a += p[0] * wt[k];
				r += p[1] * wt[k];
				g += p[2] * wt[k];
				b += p[3] * wt[k];
			}
			a = byte(a >> 12);
			r = byte(r >> 12);
			g = byte(g >> 12);
			b = byte(b >> 12);
			if (a < 255)
			{
				int ground = (((x0 + i) / cell + (y0 + j) / cell) & 1 ? 0xcc : 0xff) * (255 - a) / 255;
				r = byte(r + ground);
				g = byte(g + ground);
				b = byte(b + ground);
			}
			out[i] = SDL_MapRGB(to->format, (Uint8)r, (Uint8)g, (Uint8)b);
		}
	}
done:
	free(rows);
	free_taps(&across);
	free_taps(&down);
}

static void show(void)
{
	SDL_Surface *to = SDL_GetWindowSurface(window);
	if (!to)
		return;
	SDL_FillRect(to, NULL, SDL_MapRGB(to->format, 0x38, 0x38, 0x38));
	if (shown() && to->format->BytesPerPixel == 4)
	{
		keep_in();
		int x0 = pan_x > 0 ? (int)pan_x : 0, y0 = pan_y > 0 ? (int)pan_y : 0;
		int ox = pan_x < 0 ? (int)-pan_x : 0, oy = pan_y < 0 ? (int)-pan_y : 0;
		int w = SDL_min(drawn_w() - x0, to->w - ox), h = SDL_min(drawn_h() - y0, to->h - oy);
		if (w > 0 && h > 0)
		{
			if (SDL_MUSTLOCK(to))
				SDL_LockSurface(to);
			draw_part(to, ox, oy, x0, y0, w, h);
			if (SDL_MUSTLOCK(to))
				SDL_UnlockSurface(to);
		}
	}
	SDL_UpdateWindowSurface(window);
}

/* ---- Files ---- */

static int is_picture(const char *name)
{
	const char *dot = strrchr(name, '.');
	for (int i = 0; dot && KINDS[i]; i++)
		if (!strcasecmp(dot + 1, KINDS[i]))
			return 1;
	return 0;
}

static int by_name(const void *a, const void *b) { return strcasecmp(*(char *const *)a, *(char *const *)b); }

/* The pictures of the file's directory, and where the file is among them. */
static void list_directory(void)
{
	char dir[PATH_MAX];
	char *slash;
	for (int i = 0; i < file_count; i++)
		free(files[i]);
	free(files);
	files = NULL;
	file_count = file_at = 0;
	snprintf(dir, sizeof dir, "%s", path);
	if (!(slash = strrchr(dir, '/')))
		return;
	const char *name = path + (slash - dir) + 1;
	slash[slash == dir ? 1 : 0] = 0;
	DIR *d = opendir(dir);
	struct dirent *e;
	int room = 0;
	while (d && (e = readdir(d)))
	{
		if (e->d_name[0] == '.' || (!is_picture(e->d_name) && strcmp(e->d_name, name)))
			continue;
		if (file_count == room)
		{
			char **more = realloc(files, (size_t)(room = room ? room * 2 : 64) * sizeof *files);
			if (!more)
				break;
			files = more;
		}
		if ((files[file_count] = strdup(e->d_name)))
			file_count++;
	}
	if (d)
		closedir(d);
	if (file_count)
		qsort(files, (size_t)file_count, sizeof *files, by_name);
	for (int i = 0; i < file_count; i++)
		if (!strcmp(files[i], name))
			file_at = i;
}

/* Shows the file in place of what was shown. With `size`, the window takes the size that suits it. */
static void open_file(const char *file, int size)
{
	char whole[PATH_MAX], text[PATH_MAX + 128];
	if (!realpath(file, whole))
		snprintf(whole, sizeof whole, "%s", file);
	SDL_Cursor *was = SDL_GetCursor(), *wait = SDL_CreateSystemCursor(SDL_SYSTEM_CURSOR_WAIT);
	if (wait)
		SDL_SetCursor(wait);
	const char *why = load(whole);
	SDL_SetCursor(was);
	if (wait)
		SDL_FreeCursor(wait);
	const char *name = strrchr(whole, '/');
	if (why)
	{
		path[0] = 0;
		snprintf(text, sizeof text, "Images: cannot show %s: %s", name ? name + 1 : whole, why);
		set_title(text);
		dirty = 1;
		return;
	}
	snprintf(path, sizeof path, "%s", whole);
	list_directory();
	fitting = 1;
	if (size)
	{
		/* At its actual size if the desktop has the room (nine tenths of it), else as large as that allows; never tiny. */
		SDL_DisplayMode desk = { 0 };
		const Pic *p = shown();
		double z = 1;
		if (SDL_GetDesktopDisplayMode(0, &desk) == 0 && desk.w > 0 && desk.h > 0)
			z = fmin(1, fmin(desk.w * 0.9 / p->w, (desk.h * 0.9 - 40) / p->h));
		SDL_SetWindowSize(window, SDL_max(240, (int)(p->w * z + 0.5)), SDL_max(160, (int)(p->h * z + 0.5)));
		SDL_GetWindowSizeInPixels(window, &win_w, &win_h);
	}
	fit();
}

static void step(int by, int to_end)
{
	char next[PATH_MAX];
	char *slash;
	if (file_count < 2)
		return;
	int at = to_end ? (by > 0 ? file_count - 1 : 0) : (file_at + by + file_count) % file_count;
	if (at == file_at)
		return;
	snprintf(next, sizeof next, "%s", path);
	if (!(slash = strrchr(next, '/')))
		return;
	snprintf(slash + 1, sizeof next - (size_t)(slash + 1 - next), "%s", files[at]);
	open_file(next, 0);
}

static void edit_in_paint(void)
{
	char *argv[] = { "/bin/sh", "-c", "APP=/apps/!Paint; export APP; exec /bin/sh \"$APP/!Run\" \"$1\"", "sh", path, NULL };
	pid_t pid;
	if (path[0])
		posix_spawn(&pid, argv[0], NULL, NULL, argv, environ);
}

/* ---- The menu, keys and the pointer ---- */

enum { MENU_OPEN, MENU_OPEN_PATH, MENU_ZOOM, MENU_ZOOM_IN, MENU_ZOOM_OUT, MENU_ACTUAL, MENU_FIT, MENU_TURN, MENU_TURN_LEFT, MENU_TURN_RIGHT,
	MENU_NEXT, MENU_PREVIOUS, MENU_PAINT, MENU_QUIT };

static void show_menu(void)
{
	static char dir[PATH_MAX];
	const char *slash = strrchr(path, '/');
	SDL_bool none = shown() ? SDL_FALSE : SDL_TRUE, alone = file_count < 2 ? SDL_TRUE : SDL_FALSE;
	while (waitpid(-1, NULL, WNOHANG) > 0) {}
	if (slash)
		snprintf(dir, sizeof dir, "%.*s", (int)(slash - path) + 1, path);
	else
		snprintf(dir, sizeof dir, "/home/");
	SDL_OSSYS_MenuEntry entries[] = {
		[MENU_OPEN] = { "Open", -1, NULL, SDL_FALSE, SDL_FALSE, SDL_FALSE },
		[MENU_OPEN_PATH] = { "", MENU_OPEN, dir, SDL_FALSE, SDL_FALSE, SDL_FALSE },
		[MENU_ZOOM] = { "Zoom", -1, NULL, none, SDL_FALSE, SDL_FALSE },
		[MENU_ZOOM_IN] = { "Zoom in", MENU_ZOOM, NULL, SDL_FALSE, SDL_FALSE, SDL_FALSE },
		[MENU_ZOOM_OUT] = { "Zoom out", MENU_ZOOM, NULL, SDL_FALSE, SDL_FALSE, SDL_FALSE },
		[MENU_ACTUAL] = { "Actual size", MENU_ZOOM, NULL, SDL_FALSE, !fitting && zoom == 1 ? SDL_TRUE : SDL_FALSE, SDL_FALSE },
		[MENU_FIT] = { "Fit window", MENU_ZOOM, NULL, SDL_FALSE, fitting ? SDL_TRUE : SDL_FALSE, SDL_FALSE },
		[MENU_TURN] = { "Turn", -1, NULL, none, SDL_FALSE, SDL_TRUE },
		[MENU_TURN_LEFT] = { "Left", MENU_TURN, NULL, SDL_FALSE, SDL_FALSE, SDL_FALSE },
		[MENU_TURN_RIGHT] = { "Right", MENU_TURN, NULL, SDL_FALSE, SDL_FALSE, SDL_FALSE },
		[MENU_NEXT] = { "Next", -1, NULL, alone, SDL_FALSE, SDL_FALSE },
		[MENU_PREVIOUS] = { "Previous", -1, NULL, alone, SDL_FALSE, SDL_TRUE },
		[MENU_PAINT] = { "Edit in Paint", -1, NULL, none, SDL_FALSE, SDL_TRUE },
		[MENU_QUIT] = { "Quit", -1, NULL, SDL_FALSE, SDL_FALSE, SDL_FALSE },
	};
	SDL_OSSYS_ShowMenu("Images", entries, SDL_arraysize(entries));
}

static void pan_by(double dx, double dy)
{
	pan_x += dx;
	pan_y += dy;
	keep_in();
	dirty = 1;
}

static void on_key(SDL_Keycode k, int ctrl)
{
	int larger = drawn_w() > win_w || drawn_h() > win_h, far = (int)(60 * density);
	(void)ctrl;
	switch (k)
	{
	case SDLK_q: closing = 1; break;
	case SDLK_PLUS: case SDLK_EQUALS: case SDLK_KP_PLUS: zoom_step(1, win_w / 2, win_h / 2); break;
	case SDLK_MINUS: case SDLK_KP_MINUS: zoom_step(-1, win_w / 2, win_h / 2); break;
	case SDLK_1: case SDLK_0: case SDLK_z: zoom_to(1, win_w / 2, win_h / 2); break;
	case SDLK_f: fitting = 1; fit(); break;
	case SDLK_r: rotate(1); break;
	case SDLK_l: rotate(3); break;
	case SDLK_PAGEDOWN: case SDLK_SPACE: step(1, 0); break;
	case SDLK_PAGEUP: case SDLK_BACKSPACE: step(-1, 0); break;
	case SDLK_HOME: step(-1, 1); break;
	case SDLK_END: step(1, 1); break;
	case SDLK_RIGHT: if (larger) pan_by(far, 0); else step(1, 0); break;
	case SDLK_LEFT: if (larger) pan_by(-far, 0); else step(-1, 0); break;
	case SDLK_DOWN: if (larger) pan_by(0, far); break;
	case SDLK_UP: if (larger) pan_by(0, -far); break;
	}
}

static void on_event(const SDL_Event *e)
{
	if (e->type == SDL_OSSYS_MenuEventType())
	{
		char *text = e->user.data1;
		if (e->user.code == MENU_OPEN_PATH && text && text[0])
		{
			free(wanted);
			wanted = strdup(text);
		}
		SDL_free(text);
		switch (e->user.code)
		{
		case MENU_ZOOM_IN: zoom_step(1, win_w / 2, win_h / 2); break;
		case MENU_ZOOM_OUT: zoom_step(-1, win_w / 2, win_h / 2); break;
		case MENU_ACTUAL: zoom_to(1, win_w / 2, win_h / 2); break;
		case MENU_FIT: fitting = 1; fit(); break;
		case MENU_TURN_LEFT: rotate(3); break;
		case MENU_TURN_RIGHT: rotate(1); break;
		case MENU_NEXT: step(1, 0); break;
		case MENU_PREVIOUS: step(-1, 0); break;
		case MENU_PAINT: edit_in_paint(); break;
		case MENU_QUIT: closing = 1; break;
		}
		return;
	}
	switch (e->type)
	{
	case SDL_QUIT:
		closing = 1;
		break;
	case SDL_DROPFILE:
		free(wanted);
		wanted = strdup(e->drop.file);
		SDL_free(e->drop.file);
		break;
	case SDL_WINDOWEVENT:
		if (e->window.event == SDL_WINDOWEVENT_CLOSE)
			closing = 1;
		else if (e->window.event == SDL_WINDOWEVENT_SIZE_CHANGED || e->window.event == SDL_WINDOWEVENT_RESIZED)
		{
			SDL_GetWindowSizeInPixels(window, &win_w, &win_h);
			if (fitting)
				fit();
			keep_in();
			dirty = 1;
		}
		else if (e->window.event == SDL_WINDOWEVENT_EXPOSED)
			dirty = 1;
		break;
	case SDL_KEYDOWN:
		on_key(e->key.keysym.sym, (SDL_GetModState() & KMOD_CTRL) != 0);
		break;
	case SDL_MOUSEMOTION:
	{
		int x = (int)(e->motion.x * density + 0.5f), y = (int)(e->motion.y * density + 0.5f);
		if (dragging)
			pan_by(mouse_x - x, mouse_y - y);
		mouse_x = x;
		mouse_y = y;
		break;
	}
	case SDL_MOUSEBUTTONDOWN:
	case SDL_MOUSEBUTTONUP:
		mouse_x = (int)(e->button.x * density + 0.5f);
		mouse_y = (int)(e->button.y * density + 0.5f);
		if (e->button.button == SDL_BUTTON_LEFT)
			dragging = e->type == SDL_MOUSEBUTTONDOWN;
		else if (e->type == SDL_MOUSEBUTTONDOWN)
			show_menu();
		break;
	case SDL_MOUSEWHEEL:
	{
		int dy = e->wheel.direction == SDL_MOUSEWHEEL_FLIPPED ? -e->wheel.y : e->wheel.y;
		for (int i = 0; i < abs(dy) && i < 4; i++)
			zoom_step(dy > 0 ? 1 : -1, mouse_x, mouse_y);
		break;
	}
	}
}

/* images -t: the pictures as small JPEG files. */
static int thumbnails(int size, int n, char **names)
{
	int failed = 0;
	for (int i = 0; i + 1 < n; i += 2)
	{
		char part[PATH_MAX];
		SDL_Surface *to = NULL;
		if (load(names[i]) || !shown())
		{
			failed = 1;
			continue;
		}
		frame_at = 0;
		density = 1;
		zoom = fmin(1, (double)size / SDL_max(shown()->w, shown()->h));
		snprintf(part, sizeof part, "%s.part", names[i + 1]);
		if ((to = SDL_CreateRGBSurfaceWithFormat(0, drawn_w(), drawn_h(), 32, SDL_PIXELFORMAT_XRGB8888)))
		{
			draw_part(to, 0, 0, 0, 0, to->w, to->h);
			if (IMG_SaveJPG(to, part, 85) != 0 || rename(part, names[i + 1]) != 0)
			{
				unlink(part);
				failed = 1;
			}
			SDL_FreeSurface(to);
		}
		else
			failed = 1;
	}
	free_frames();
	return failed;
}

int main(int argc, char **argv)
{
	const char *file = argc > 1 ? argv[1] : NULL;
	if (argc >= 5 && !strcmp(argv[1], "-t") && atoi(argv[2]) >= 16 && atoi(argv[2]) <= 1024)
		return thumbnails(atoi(argv[2]), argc - 3, argv + 3);
	SDL_SetMainReady();
	if (SDL_Init(SDL_INIT_VIDEO) != 0)
	{
		fprintf(stderr, "images: %s\n", SDL_GetError());
		return 1;
	}
	window = SDL_CreateWindow(file ? "Images" : "Images: drop a picture on this window", SDL_WINDOWPOS_UNDEFINED, SDL_WINDOWPOS_UNDEFINED, 480, 320,
		SDL_WINDOW_RESIZABLE | SDL_WINDOW_ALLOW_HIGHDPI);
	if (!window)
	{
		fprintf(stderr, "images: %s\n", SDL_GetError());
		return 1;
	}
	SDL_GetWindowSizeInPixels(window, &win_w, &win_h);
	if (win_w > 480)
		density = win_w / 480.0f;
	SDL_EventState(SDL_DROPFILE, SDL_ENABLE);
	if (file)
		open_file(file, 1);
	dirty = 1;
	while (!closing)
	{
		SDL_Event e;
		int timeout = -1, got;
		if (dirty || wanted)
			timeout = 0;
		else if (frame_count > 1)
		{
			Uint32 now = SDL_GetTicks();
			timeout = SDL_TICKS_PASSED(now, frame_due) ? 0 : (int)(frame_due - now);
		}
		got = timeout < 0 ? SDL_WaitEvent(&e) : SDL_WaitEventTimeout(&e, timeout);
		if (got)
			do
				on_event(&e);
			while (!closing && SDL_PollEvent(&e));
		if (closing)
			break;
		if (wanted)
		{
			char *next = wanted;
			wanted = NULL;
			open_file(next, 0);
			free(next);
		}
		if (frame_count > 1 && SDL_TICKS_PASSED(SDL_GetTicks(), frame_due))
		{
			frame_at = (frame_at + 1) % frame_count;
			frame_due = SDL_GetTicks() + (Uint32)delays[frame_at];
			dirty = 1;
		}
		if (dirty)
		{
			dirty = 0;
			show();
		}
	}
	free_frames();
	SDL_DestroyWindow(window);
	SDL_Quit();
	return 0;
}
