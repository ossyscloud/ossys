/* libs: SDL's helper libraries inside OSSys (toolchains/ports/sdl2-libs; test/run.ts runs it on the
   whole stack in Node, with the files of test/data.py in /data). Each part prints "ok <part> ..."
   or "FAIL ..."; the program ends "PASS" if none failed.

     image   SDL2_image: a PNG made outside (every pixel known, alpha too), a JPEG saved by
             SDL2_image's own encoder and read back by stb_image, and a BMP
     ttf     SDL2_ttf over FreeType: DejaVu Sans, a string drawn with anti-aliasing
     gfx     SDL2_gfx: a filled circle on a software renderer, a surface zoomed
     lzma    liblzma: 64 KiB through the .xz encoder and decoder
     physfs  PhysicsFS: the zip mounted, a file in it read, a file written in a write directory
     xml     libxml2: the document read from the zip, its root, attributes, children and an XPath
     mixer   libvorbisenc makes a second of tone as Ogg Vorbis (440 Hz, left at half of full scale,
             right at a quarter); SDL2_mixer plays it as music through SDL's audio on /dev/dsp
             (run.ts checks what the stand-in for the page played) and loads it as a chunk */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include "SDL.h"
#include "SDL_image.h"
#include "SDL_ttf.h"
#include "SDL_mixer.h"
#include "SDL2_gfxPrimitives.h"
#include "SDL2_rotozoom.h"
#include <physfs.h>
#include <lzma.h>
#include <libxml/parser.h>
#include <libxml/xpath.h>
#include <vorbis/vorbisenc.h>

static int failures;
#define CHECK(cond, ...) do { if (!(cond)) { printf("FAIL %s: ", #cond); printf(__VA_ARGS__); printf("\n"); failures++; } } while (0)

static Uint32 rgba_at(SDL_Surface *s, int x, int y)
{
    const Uint8 *p = (const Uint8 *)s->pixels + y * s->pitch + x * 4;
    return ((Uint32)p[0] << 24) | ((Uint32)p[1] << 16) | ((Uint32)p[2] << 8) | p[3];
}

static int near(int a, int b, int by) { return abs(a - b) <= by; }

static void image(void)
{
    SDL_Surface *png = IMG_Load("/data/test.png"), *s, *jpg, *bmp;
    SDL_RWops *rw;
    int x, y, wrong = 0;
    CHECK(png != NULL, "%s", IMG_GetError());
    if (!png) return;
    s = SDL_ConvertSurfaceFormat(png, SDL_PIXELFORMAT_RGBA32, 0);
    CHECK(s->w == 16 && s->h == 8, "%dx%d", s->w, s->h);
    for (y = 0; y < 8; y++)
        for (x = 0; x < 16; x++) {
            Uint32 want = ((Uint32)(16 * x) << 24) | ((Uint32)(32 * y) << 16) | ((Uint32)(255 - 8 * x) << 8) | ((x + y) % 5 ? 255 : 128);
            if (rgba_at(s, x, y) != want && wrong++ < 3) printf("FAIL png pixel %d,%d is %08x, not %08x\n", x, y, rgba_at(s, x, y), want);
        }
    CHECK(wrong == 0, "%d pixels of the PNG are wrong", wrong);
    printf("ok image png %dx%d, %d pixels checked\n", s->w, s->h, s->w * s->h);
    SDL_FreeSurface(s);

    /* A JPEG: two flat blocks, saved and read back. */
    s = SDL_CreateRGBSurfaceWithFormat(0, 32, 16, 32, SDL_PIXELFORMAT_RGBA32);
    SDL_FillRect(s, &(SDL_Rect){ 0, 0, 16, 16 }, SDL_MapRGB(s->format, 200, 40, 40));
    SDL_FillRect(s, &(SDL_Rect){ 16, 0, 16, 16 }, SDL_MapRGB(s->format, 40, 40, 200));
    CHECK(IMG_SaveJPG(s, "/tmp/test.jpg", 90) == 0, "%s", IMG_GetError());
    rw = SDL_RWFromFile("/tmp/test.jpg", "rb");
    CHECK(rw && IMG_isJPG(rw), "not a JPEG");
    if (rw) SDL_RWclose(rw);
    jpg = IMG_Load("/tmp/test.jpg");
    CHECK(jpg != NULL, "%s", IMG_GetError());
    if (jpg) {
        SDL_Surface *j = SDL_ConvertSurfaceFormat(jpg, SDL_PIXELFORMAT_RGBA32, 0);
        Uint32 a = rgba_at(j, 6, 8), b = rgba_at(j, 26, 8);
        CHECK(j->w == 32 && j->h == 16, "%dx%d", j->w, j->h);
        CHECK(near(a >> 24, 200, 12) && near((a >> 16) & 255, 40, 12) && near((a >> 8) & 255, 40, 12), "left block %08x", a);
        CHECK(near(b >> 24, 40, 12) && near((b >> 16) & 255, 40, 12) && near((b >> 8) & 255, 200, 12), "right block %08x", b);
        printf("ok image jpeg %dx%d, %08x %08x\n", j->w, j->h, a, b);
        SDL_FreeSurface(j);
        SDL_FreeSurface(jpg);
    }
    CHECK(SDL_SaveBMP(s, "/tmp/test.bmp") == 0, "%s", SDL_GetError());
    bmp = IMG_Load("/tmp/test.bmp");
    CHECK(bmp && bmp->w == 32, "%s", IMG_GetError());
    if (bmp) {
        SDL_Surface *b = SDL_ConvertSurfaceFormat(bmp, SDL_PIXELFORMAT_RGBA32, 0);
        CHECK(rgba_at(b, 20, 3) == 0x2828c8ff, "bmp %08x", rgba_at(b, 20, 3));
        printf("ok image bmp\n");
        SDL_FreeSurface(b);
        SDL_FreeSurface(bmp);
    }
    SDL_FreeSurface(s);
    SDL_FreeSurface(png);
}

static void ttf(void)
{
    TTF_Font *font;
    SDL_Surface *text;
    int x, y, inked = 0, partly = 0, w = 0, h = 0, ft[3];
    CHECK(TTF_Init() == 0, "%s", TTF_GetError());
    font = TTF_OpenFont("/data/DejaVuSans.ttf", 24);
    CHECK(font != NULL, "%s", TTF_GetError());
    if (!font) return;
    CHECK(strcmp(TTF_FontFaceFamilyName(font), "DejaVu Sans") == 0, "family %s", TTF_FontFaceFamilyName(font));
    text = TTF_RenderUTF8_Blended(font, "OSSys", (SDL_Color){ 255, 255, 255, 255 });
    CHECK(text != NULL, "%s", TTF_GetError());
    if (!text) return;
    TTF_SizeUTF8(font, "OSSys", &w, &h);
    SDL_LockSurface(text);
    for (y = 0; y < text->h; y++)
        for (x = 0; x < text->w; x++) {
            Uint32 p = ((Uint32 *)((Uint8 *)text->pixels + y * text->pitch))[x];
            Uint8 r, g, b, a;
            SDL_GetRGBA(p, text->format, &r, &g, &b, &a);
            if (a > 200) inked++;
            else if (a > 20) partly++;
        }
    SDL_UnlockSurface(text);
    CHECK(text->w == w && text->h == h, "drawn %dx%d, measured %dx%d", text->w, text->h, w, h);
    CHECK(text->w > 50 && text->h >= 24 && inked > 100 && partly > 20, "%dx%d, %d inked, %d partly", text->w, text->h, inked, partly);
    TTF_GetFreeTypeVersion(&ft[0], &ft[1], &ft[2]);
    printf("ok ttf %s %s: \"OSSys\" at 24 points is %dx%d, %d pixels inked and %d partly (FreeType %d.%d.%d)\n",
           TTF_FontFaceFamilyName(font), TTF_FontFaceStyleName(font), text->w, text->h, inked, partly, ft[0], ft[1], ft[2]);
    SDL_FreeSurface(text);
    TTF_CloseFont(font);
    TTF_Quit();
}

static void gfx(void)
{
    SDL_Surface *c = SDL_CreateRGBSurfaceWithFormat(0, 21, 21, 32, SDL_PIXELFORMAT_RGBA32), *z;
    SDL_Renderer *r = SDL_CreateSoftwareRenderer(c);
    CHECK(r != NULL, "%s", SDL_GetError());
    if (!r) return;
    SDL_SetRenderDrawColor(r, 0, 0, 0, 255);
    SDL_RenderClear(r);
    filledCircleRGBA(r, 10, 10, 6, 0, 255, 0, 255);
    aalineRGBA(r, 0, 20, 20, 20, 255, 0, 0, 255);
    SDL_RenderPresent(r);
    CHECK(rgba_at(c, 10, 10) == 0x00ff00ff && rgba_at(c, 14, 10) == 0x00ff00ff, "inside %08x %08x", rgba_at(c, 10, 10), rgba_at(c, 14, 10));
    CHECK(rgba_at(c, 0, 0) == 0x000000ff && rgba_at(c, 18, 3) == 0x000000ff, "outside %08x %08x", rgba_at(c, 0, 0), rgba_at(c, 18, 3));
    CHECK((rgba_at(c, 10, 20) >> 24) > 100, "line %08x", rgba_at(c, 10, 20));
    z = rotozoomSurface(c, 0, 2.0, SMOOTHING_OFF);
    CHECK(z && z->w == 42 && z->h == 42, "zoomed %dx%d", z ? z->w : 0, z ? z->h : 0);
    printf("ok gfx circle and line drawn; zoomed to %dx%d\n", z ? z->w : 0, z ? z->h : 0);
    SDL_FreeSurface(z);
    SDL_DestroyRenderer(r);
    SDL_FreeSurface(c);
}

static void xz(void)
{
    static uint8_t in[65536], packed[70000], back[65536];
    size_t packed_len = 0, inpos = 0, backpos = 0, i;
    uint64_t memlimit = UINT64_MAX;
    lzma_ret r;
    for (i = 0; i < sizeof in; i++) in[i] = "the quick brown fox jumps over the lazy dog "[i % 44] ^ (uint8_t)(i / 4096);
    r = lzma_easy_buffer_encode(1, LZMA_CHECK_CRC64, NULL, in, sizeof in, packed, &packed_len, sizeof packed);
    CHECK(r == LZMA_OK, "encode %d", r);
    r = lzma_stream_buffer_decode(&memlimit, 0, NULL, packed, &inpos, packed_len, back, &backpos, sizeof back);
    CHECK(r == LZMA_OK && backpos == sizeof in && memcmp(in, back, sizeof in) == 0, "decode %d, %zu bytes", r, backpos);
    printf("ok lzma %s: %zu bytes to %zu and back\n", lzma_version_string(), sizeof in, packed_len);
}

static char *zipped_xml;
static PHYSFS_sint64 zipped_xml_len;

static void physfs(const char *argv0)
{
    PHYSFS_File *f;
    char **names, **n, line[64] = "";
    FILE *out;
    CHECK(PHYSFS_init(argv0), "%s", PHYSFS_getErrorByCode(PHYSFS_getLastErrorCode()));
    CHECK(PHYSFS_mount("/data/test.zip", NULL, 1), "%s", PHYSFS_getErrorByCode(PHYSFS_getLastErrorCode()));
    PHYSFS_Stat st;
    CHECK(PHYSFS_exists("city/data.xml") && PHYSFS_stat("city", &st) && st.filetype == PHYSFS_FILETYPE_DIRECTORY, "not found in the zip");
    names = PHYSFS_enumerateFiles("");
    printf("ok physfs %d.%d.%d: the zip holds", PHYSFS_VER_MAJOR, PHYSFS_VER_MINOR, PHYSFS_VER_PATCH);
    for (n = names; *n; n++) printf(" %s", *n);
    printf("\n");
    PHYSFS_freeList(names);
    f = PHYSFS_openRead("city/data.xml");
    CHECK(f != NULL, "%s", PHYSFS_getErrorByCode(PHYSFS_getLastErrorCode()));
    if (!f) return;
    zipped_xml_len = PHYSFS_fileLength(f);
    zipped_xml = malloc(zipped_xml_len + 1);
    CHECK(PHYSFS_readBytes(f, zipped_xml, zipped_xml_len) == zipped_xml_len, "short read");
    zipped_xml[zipped_xml_len] = 0;
    PHYSFS_close(f);
    CHECK(strstr(zipped_xml, "Testville") != NULL, "contents");
    /* A write directory, for a game's saves. */
    CHECK(PHYSFS_setWriteDir("/tmp"), "%s", PHYSFS_getErrorByCode(PHYSFS_getLastErrorCode()));
    f = PHYSFS_openWrite("physfs-save.txt");
    CHECK(f && PHYSFS_writeBytes(f, "saved\n", 6) == 6 && PHYSFS_close(f), "write");
    out = fopen("/tmp/physfs-save.txt", "r");
    CHECK(out && fgets(line, sizeof line, out) && strcmp(line, "saved\n") == 0, "written: %s", line);
    if (out) fclose(out);
    printf("ok physfs read %lld bytes of city/data.xml; wrote /tmp/physfs-save.txt\n", (long long)zipped_xml_len);
    PHYSFS_deinit();
}

static void xml(void)
{
    xmlDocPtr doc;
    xmlNodePtr root, c;
    xmlChar *name;
    xmlXPathContextPtr ctx;
    xmlXPathObjectPtr farms;
    int buildings = 0;
    if (!zipped_xml) { printf("FAIL xml: nothing read from the zip\n"); failures++; return; }
    LIBXML_TEST_VERSION
    doc = xmlReadMemory(zipped_xml, (int)zipped_xml_len, "data.xml", NULL, XML_PARSE_NONET);
    CHECK(doc != NULL, "not parsed");
    if (!doc) return;
    root = xmlDocGetRootElement(doc);
    name = xmlGetProp(root, (const xmlChar *)"name");
    CHECK(xmlStrcmp(root->name, (const xmlChar *)"city") == 0 && xmlStrcmp(name, (const xmlChar *)"Testville") == 0, "root %s name %s", root->name, name);
    for (c = root->children; c; c = c->next)
        if (c->type == XML_ELEMENT_NODE && xmlStrcmp(c->name, (const xmlChar *)"building") == 0) buildings++;
    CHECK(buildings == 3, "%d buildings", buildings);
    ctx = xmlXPathNewContext(doc);
    farms = xmlXPathEvalExpression((const xmlChar *)"count(//building[@kind='farm' and @x=3])", ctx);
    CHECK(farms && farms->type == XPATH_NUMBER && farms->floatval == 1, "xpath");
    printf("ok xml libxml2 %s: <%s name=\"%s\"> with %d buildings, one farm by XPath\n", xmlParserVersion, root->name, name, buildings);
    xmlXPathFreeObject(farms);
    xmlXPathFreeContext(ctx);
    xmlFree(name);
    xmlFreeDoc(doc);
    xmlCleanupParser();
}

/* A second of tone as Ogg Vorbis, by libvorbisenc. */
static int encode_tone(const char *path)
{
    vorbis_info vi;
    vorbis_comment vc;
    vorbis_dsp_state vd;
    vorbis_block vb;
    ogg_stream_state os;
    ogg_page og;
    ogg_packet op, h1, h2, h3;
    FILE *f = fopen(path, "wb");
    int made = 0, eos = 0;
    double phase = 0;
    if (!f) return 0;
    vorbis_info_init(&vi);
    if (vorbis_encode_init_vbr(&vi, 2, 48000, 0.5f) != 0) return 0;
    vorbis_comment_init(&vc);
    vorbis_comment_add_tag(&vc, "TITLE", "OSSys test tone");
    vorbis_analysis_init(&vd, &vi);
    vorbis_block_init(&vd, &vb);
    ogg_stream_init(&os, 1);
    vorbis_analysis_headerout(&vd, &vc, &h1, &h2, &h3);
    ogg_stream_packetin(&os, &h1);
    ogg_stream_packetin(&os, &h2);
    ogg_stream_packetin(&os, &h3);
    while (ogg_stream_flush(&os, &og)) { fwrite(og.header, 1, og.header_len, f); fwrite(og.body, 1, og.body_len, f); }
    while (!eos) {
        if (made < 48000) {
            float **buf = vorbis_analysis_buffer(&vd, 1024);
            int i, n = 48000 - made < 1024 ? 48000 - made : 1024;
            for (i = 0; i < n; i++) {
                buf[0][i] = (float)(0.5 * sin(phase));
                buf[1][i] = (float)(0.25 * sin(phase));
                phase += 2 * M_PI * 440 / 48000;
            }
            vorbis_analysis_wrote(&vd, n);
            made += n;
        } else {
            vorbis_analysis_wrote(&vd, 0);
        }
        while (vorbis_analysis_blockout(&vd, &vb) == 1) {
            vorbis_analysis(&vb, NULL);
            vorbis_bitrate_addblock(&vb);
            while (vorbis_bitrate_flushpacket(&vd, &op)) {
                ogg_stream_packetin(&os, &op);
                while (ogg_stream_pageout(&os, &og)) {
                    fwrite(og.header, 1, og.header_len, f);
                    fwrite(og.body, 1, og.body_len, f);
                    if (ogg_page_eos(&og)) eos = 1;
                }
            }
        }
    }
    ogg_stream_clear(&os);
    vorbis_block_clear(&vb);
    vorbis_dsp_clear(&vd);
    vorbis_comment_clear(&vc);
    vorbis_info_clear(&vi);
    fclose(f);
    return 1;
}

static void mixer(void)
{
    Mix_Music *music;
    Mix_Chunk *chunk;
    Uint32 t0, took;
    int freq = 0, channels = 0, i, peak = 0;
    Uint16 format = 0;
    long size;
    FILE *f;
    t0 = SDL_GetTicks();
    CHECK(encode_tone("/tmp/tone.ogg"), "could not encode");
    f = fopen("/tmp/tone.ogg", "rb");
    fseek(f, 0, SEEK_END);
    size = ftell(f);
    fclose(f);
    printf("ok mixer encoded a second of tone as Ogg Vorbis: %ld bytes in %u ms\n", size, SDL_GetTicks() - t0);
    CHECK((Mix_Init(MIX_INIT_OGG) & MIX_INIT_OGG) != 0, "%s", Mix_GetError());
    CHECK(Mix_OpenAudio(48000, AUDIO_S16LSB, 2, 1024) == 0, "%s", Mix_GetError());
    Mix_QuerySpec(&freq, &format, &channels);
    printf("ok mixer opened %d Hz, %d channels, on %s; music decoders:", freq, channels, SDL_GetCurrentAudioDriver());
    for (i = 0; i < Mix_GetNumMusicDecoders(); i++) printf(" %s", Mix_GetMusicDecoder(i));
    printf("\n");
    chunk = Mix_LoadWAV("/tmp/tone.ogg");
    CHECK(chunk != NULL, "%s", Mix_GetError());
    if (chunk) {
        for (i = 0; i < (int)chunk->alen / 2; i++) { int v = abs(((Sint16 *)chunk->abuf)[i]); if (v > peak) peak = v; }
        CHECK(near((int)chunk->alen, 48000 * 4, 4096) && near(peak, 16384, 1600), "chunk of %u bytes, peak %d", chunk->alen, peak);
        printf("ok mixer chunk: %u bytes, peak %d\n", chunk->alen, peak);
        Mix_FreeChunk(chunk);
    }
    music = Mix_LoadMUS("/tmp/tone.ogg");
    CHECK(music != NULL, "%s", Mix_GetError());
    if (!music) return;
    CHECK(Mix_GetMusicType(music) == MUS_OGG, "type %d", Mix_GetMusicType(music));
    t0 = SDL_GetTicks();
    CHECK(Mix_PlayMusic(music, 0) == 0, "%s", Mix_GetError());
    while (Mix_PlayingMusic() && SDL_GetTicks() - t0 < 10000) SDL_Delay(20);
    took = SDL_GetTicks() - t0;
    CHECK(!Mix_PlayingMusic() && took >= 900, "played for %u ms", took);
    SDL_Delay(200);
    printf("ok mixer played the music in %u ms\n", took);
    Mix_FreeMusic(music);
    Mix_CloseAudio();
    Mix_Quit();
}

int main(int argc, char **argv)
{
    const char *only = argc > 1 ? argv[1] : "";
    SDL_version v;
    if (SDL_Init(SDL_INIT_AUDIO) != 0) {
        printf("FAIL SDL_Init: %s\n", SDL_GetError());
        return 1;
    }
    SDL_GetVersion(&v);
    printf("SDL %d.%d.%d, SDL2_image %d.%d.%d, SDL2_ttf %d.%d.%d, SDL2_mixer %d.%d.%d\n", v.major, v.minor, v.patch,
           IMG_Linked_Version()->major, IMG_Linked_Version()->minor, IMG_Linked_Version()->patch,
           TTF_Linked_Version()->major, TTF_Linked_Version()->minor, TTF_Linked_Version()->patch,
           Mix_Linked_Version()->major, Mix_Linked_Version()->minor, Mix_Linked_Version()->patch);
    fflush(stdout);
#define PART(name, call) if (!*only || strcmp(only, name) == 0) { call; fflush(stdout); }
    PART("image", image());
    PART("ttf", ttf());
    PART("gfx", gfx());
    PART("lzma", xz());
    PART("physfs", physfs(argv[0]));
    PART("xml", xml());
    PART("mixer", mixer());
    SDL_Quit();
    printf(failures ? "FAILED %d\n" : "PASS\n", failures);
    return failures ? 1 : 0;
}
