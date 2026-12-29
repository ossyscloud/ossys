// llama-talk (/usr/bin/llama-talk): a language model held in memory for a conversation, for !Angus (ADR 0170). OSSys's
// own (BSD-3-Clause), linked with llama.cpp's library.
//
//   llama-talk -m model.gguf [-c tokens] [-t threads]
//
// Standard input: a line of JSON for each question, the whole conversation, {"messages": [{"role", "content"}, ...]}.
// What of it is the same as last time is not read again. Standard output, a line of JSON each:
//   {"ready": true, "context": n}             once the model is in memory
//   {"text": "..."}                           a piece of the answer
//   {"done": "stop" | "length" | "stopped", "in": n, "out": n}   the end: its own, no more room, or a line came
//   {"error": "too-long", "tokens": n, "context": n}             the conversation leaves no room for an answer
//   {"error": "..."}
// A line that comes during an answer stops it; one with no messages does nothing else. The end of the input ends the program.
#include "llama.h"
#include "nlohmann/json.hpp"
#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <poll.h>
#include <string>
#include <vector>

using json = nlohmann::ordered_json;

// Tokens read at a time: small, so that a long text is soon given up when a line comes.
static const int STEP = 128;
// Room kept for an answer.
static const int ANSWER = 512;

static void say(const json & j) {
    std::string line = j.dump(-1, ' ', false, json::error_handler_t::replace);
    line += '\n';
    fwrite(line.data(), 1, line.size(), stdout);
    fflush(stdout);
}

static bool line_waits() {
    if (std::cin.rdbuf()->in_avail() > 0) return true;
    struct pollfd p = { 0, POLLIN, 0 };
    return poll(&p, 1, 0) > 0;
}

// How much of `s` is whole characters of UTF-8 (a token may end inside one).
static size_t whole(const std::string & s) {
    size_t n = s.size();
    for (size_t back = 1; back <= 3 && back <= n; back++) {
        unsigned char c = (unsigned char) s[n - back];
        if ((c & 0xc0) == 0x80) continue;
        size_t want = c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : c >= 0xc0 ? 2 : 1;
        return want > back ? n - back : n;
    }
    return n;
}

int main(int argc, char ** argv) {
    const char * path = nullptr;
    int n_ctx = 4096, threads = 4;
    for (int i = 1; i + 1 < argc; i += 2) {
        if (!strcmp(argv[i], "-m")) path = argv[i + 1];
        else if (!strcmp(argv[i], "-c")) n_ctx = atoi(argv[i + 1]);
        else if (!strcmp(argv[i], "-t")) threads = atoi(argv[i + 1]);
    }
    if (!path || n_ctx < 2 * ANSWER || threads < 1) {
        fputs("usage: llama-talk -m model.gguf [-c tokens] [-t threads]   (lines of JSON; !Angus runs it)\n", stderr);
        return 2;
    }
    std::ios::sync_with_stdio(false);
    llama_log_set([](enum ggml_log_level level, const char * text, void *) { if (level >= GGML_LOG_LEVEL_ERROR) fputs(text, stderr); }, nullptr);
    llama_backend_init();

    llama_model_params mp = llama_model_default_params();
    mp.n_gpu_layers = 0;
    // (Read once: OSSys's mmap of a file is a copy, so mapping it would hold it twice.)
    mp.load_mode = LLAMA_LOAD_MODE_NONE;
    llama_model * model = llama_model_load_from_file(path, mp);
    if (!model) { say({{"error", "the model could not be read"}}); return 1; }
    const llama_vocab * vocab = llama_model_get_vocab(model);
    llama_context_params cp = llama_context_default_params();
    cp.n_ctx = (uint32_t) n_ctx;
    cp.n_batch = cp.n_ubatch = STEP;
    cp.n_threads = cp.n_threads_batch = threads;
    llama_context * ctx = llama_init_from_model(model, cp);
    if (!ctx) { say({{"error", "not enough memory for the model"}}); return 1; }
    llama_batch_ext * batch = llama_batch_ext_init(ctx);
    llama_sampler * sampler = llama_sampler_chain_init(llama_sampler_chain_default_params());
    // (The likeliest word each time, those just used a little less likely, or a small model repeats itself.)
    llama_sampler_chain_add(sampler, llama_sampler_init_penalties(llama_vocab_n_tokens(vocab), 128, 1.05f, 0.0f, 0.0f));
    llama_sampler_chain_add(sampler, llama_sampler_init_greedy());
    n_ctx = (int) llama_n_ctx(ctx);
    say({{"ready", true}, {"context", n_ctx}});

    // The tokens whose state the context holds.
    std::vector<llama_token> held;
    auto feed = [&](const llama_token * t, int n) {
        llama_batch_ext_clear(batch);
        for (int i = 0; i < n; i++) {
            int32_t at = llama_batch_ext_add_token(batch, 0, t[i]);
            llama_pos pos = (llama_pos) held.size() + i;
            llama_batch_ext_set_pos(batch, at, &pos);
        }
        llama_batch_ext_set_output_logits(batch, n - 1, true);
        if (llama_process(ctx, LLAMA_PROCESS_TYPE_DECODE, batch) != 0) return false;
        held.insert(held.end(), t, t + n);
        return true;
    };

    std::string line;
    while (std::getline(std::cin, line)) {
        std::vector<std::pair<std::string, std::string>> said;
        try {
            json j = json::parse(line);
            if (!j.contains("messages")) continue;
            for (const auto & m : j["messages"]) said.emplace_back(m.at("role").get<std::string>(), m.at("content").get<std::string>());
        } catch (const std::exception &) {
            say({{"error", "not a question"}});
            continue;
        }
        std::vector<llama_chat_message> chat;
        for (const auto & m : said) chat.push_back({ m.first.c_str(), m.second.c_str() });
        // (A model whose template the library does not know is spoken to in ChatML, the commonest.)
        const char * tmpl = llama_model_chat_template(model, nullptr);
        int n = tmpl ? llama_chat_apply_template(tmpl, chat.data(), chat.size(), true, nullptr, 0) : -1;
        if (n < 0) n = llama_chat_apply_template(tmpl = "chatml", chat.data(), chat.size(), true, nullptr, 0);
        if (n < 0) { say({{"error", "not a question"}}); continue; }
        std::string prompt((size_t) n + 1, 0);
        llama_chat_apply_template(tmpl, chat.data(), chat.size(), true, prompt.data(), n + 1);
        prompt.resize((size_t) n);
        std::vector<llama_token> tokens(prompt.size() + 8);
        // (Too little room, and it says how much is wanted.)
        for (int again = 0; again < 2; again++) {
            n = llama_tokenize(vocab, prompt.data(), (int32_t) prompt.size(), tokens.data(), (int32_t) tokens.size(), true, true);
            if (n < 0) tokens.resize((size_t) -n);
        }
        if (n <= 0) { say({{"error", "not a question"}}); continue; }
        tokens.resize((size_t) n);
        if (n + ANSWER > n_ctx) { say({{"error", "too-long"}, {"tokens", n}, {"context", n_ctx}}); continue; }

        // What is held already is kept as far as it is the same (but the last token, whose answer is wanted).
        size_t same = 0;
        while (same < held.size() && same + 1 < tokens.size() && held[same] == tokens[same]) same++;
        if (!llama_memory_seq_rm(llama_get_memory(ctx), 0, (llama_pos) same, -1)) {
            llama_memory_seq_rm(llama_get_memory(ctx), 0, -1, -1);
            same = 0;
        }
        held.resize(same);
        const char * end = nullptr;
        bool failed = false;
        while (held.size() < tokens.size() && !end && !failed) {
            if (line_waits()) end = "stopped";
            else failed = !feed(tokens.data() + held.size(), std::min<int>(STEP, (int) (tokens.size() - held.size())));
        }
        llama_sampler_reset(sampler);
        std::string piece;
        int out = 0;
        while (!end && !failed) {
            llama_token t = llama_sampler_sample(sampler, ctx, -1);
            if (llama_vocab_is_eog(vocab, t)) { end = "stop"; break; }
            char buf[256];
            int got = llama_token_to_piece(vocab, t, buf, sizeof buf, 0, false);
            if (got > 0) piece.append(buf, (size_t) got);
            out++;
            if (size_t w = whole(piece)) { say({{"text", piece.substr(0, w)}}); piece.erase(0, w); }
            if ((int) held.size() + 1 >= n_ctx) end = "length";
            else if (line_waits()) end = "stopped";
            else failed = !feed(&t, 1);
        }
        if (failed) say({{"error", "the model stopped working"}});
        else say({{"done", end}, {"in", n}, {"out", out}});
    }
    llama_batch_ext_free(batch);
    llama_sampler_free(sampler);
    llama_free(ctx);
    llama_model_free(model);
    return 0;
}
