/* SDL's OpenGL ES on the desktop (SDL_ossysopengles.c), for tests/e2e/sdl.spec.ts: a window "SDL GL" of
   160 by 120 with an OpenGL ES 2.0 context; a green background and a yellow square drawn from a client-side vertex array
   and client-side indices (what WebGL itself does not have). The first frame is read back and printed
   ("sdlgl center=R,G,B corner=R,G,B"); the program then swaps once a frame until the window is closed, printing
   "sdlgl resized WxH drawable WxH" when the user resizes it. With SDL_VIDEODRIVER=ossys_null, or no desktop, it says
   why it has no context and ends. */
#include <stdio.h>
#include "SDL.h"
#include "SDL_opengles2.h"

static GLuint shader(GLenum type, const char *src)
{
    GLuint s = glCreateShader(type);
    glShaderSource(s, 1, &src, NULL);
    glCompileShader(s);
    return s;
}

int main(int argc, char **argv)
{
    static const GLfloat square[] = { -0.5f, -0.5f, 0.5f, -0.5f, 0.5f, 0.5f, -0.5f, 0.5f };
    static const GLubyte indices[] = { 0, 1, 2, 0, 2, 3 };
    SDL_Window *window;
    SDL_GLContext context;
    GLuint p;
    int frame = 0, running = 1;
    (void)argc;
    (void)argv;
    if (SDL_Init(SDL_INIT_VIDEO) < 0) {
        printf("sdlgl init failed: %s\n", SDL_GetError());
        return 1;
    }
    SDL_GL_SetAttribute(SDL_GL_CONTEXT_PROFILE_MASK, SDL_GL_CONTEXT_PROFILE_ES);
    SDL_GL_SetAttribute(SDL_GL_CONTEXT_MAJOR_VERSION, 2);
    SDL_GL_SetAttribute(SDL_GL_CONTEXT_MINOR_VERSION, 0);
    window = SDL_CreateWindow("SDL GL", SDL_WINDOWPOS_UNDEFINED, SDL_WINDOWPOS_UNDEFINED, 160, 120, SDL_WINDOW_OPENGL | SDL_WINDOW_RESIZABLE);
    context = window ? SDL_GL_CreateContext(window) : NULL;
    if (!context) {
        printf("sdlgl no context: %s\n", SDL_GetError());
        fflush(stdout);
        return 1;
    }
    SDL_GL_SetSwapInterval(1);
    printf("sdlgl %s\n", (const char *)glGetString(GL_VERSION));
    p = glCreateProgram();
    glAttachShader(p, shader(GL_VERTEX_SHADER, "attribute vec2 pos; void main() { gl_Position = vec4(pos, 0.0, 1.0); }"));
    glAttachShader(p, shader(GL_FRAGMENT_SHADER, "precision mediump float; uniform vec4 colour; void main() { gl_FragColor = colour; }"));
    glBindAttribLocation(p, 0, "pos");
    glLinkProgram(p);
    glUseProgram(p);
    glUniform4f(glGetUniformLocation(p, "colour"), 1.0f, 1.0f, 0.0f, 1.0f);
    /* Client-side arrays: no buffer is bound. */
    glBindBuffer(GL_ARRAY_BUFFER, 0);
    glEnableVertexAttribArray(0);
    glVertexAttribPointer(0, 2, GL_FLOAT, GL_FALSE, 0, square);
    while (running) {
        SDL_Event e;
        int w, h;
        while (SDL_PollEvent(&e)) {
            if (e.type == SDL_QUIT) {
                running = 0;
            } else if (e.type == SDL_WINDOWEVENT && e.window.event == SDL_WINDOWEVENT_RESIZED) {
                SDL_GL_GetDrawableSize(window, &w, &h);
                printf("sdlgl resized %dx%d drawable %dx%d\n", e.window.data1, e.window.data2, w, h);
                fflush(stdout);
            }
        }
        SDL_GL_GetDrawableSize(window, &w, &h);
        glViewport(0, 0, w, h);
        glClearColor(0.0f, 0.6f, 0.2f, 1.0f);
        glClear(GL_COLOR_BUFFER_BIT);
        glDrawElements(GL_TRIANGLES, 6, GL_UNSIGNED_BYTE, indices);
        if (frame++ == 0) {
            GLubyte c[4], k[4];
            glReadPixels(w / 2, h / 2, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, c);
            glReadPixels(1, 1, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, k);
            printf("sdlgl center=%d,%d,%d corner=%d,%d,%d error=0x%x\n", c[0], c[1], c[2], k[0], k[1], k[2], glGetError());
            fflush(stdout);
        }
        SDL_GL_SwapWindow(window);
    }
    SDL_GL_DeleteContext(context);
    SDL_DestroyWindow(window);
    SDL_Quit();
    return 0;
}
