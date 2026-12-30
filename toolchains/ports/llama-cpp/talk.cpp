// llama-talk (/usr/bin/llama-talk): a language model held in memory for a conversation, for !Angus (ADR 0170). OSSys's
// own (BSD-3-Clause), linked with llama.cpp's library.
//
//   llama-talk -m model.gguf [-c tokens] [-t threads] [-b tokens] [-k pattern]
//
// -b: tokens read at a time: few by the processor, so that a long text is soon given up when a line comes; a graphics card
// wants more. -k: what of the model stays on the processor when there is a card (ossys.localmodel says why).
//
// Standard input: a line of JSON for each question, the whole conversation, {"messages": [{"role", "content"}, ...]}.
// What of it is the same as last time is not read again. With "begun": "..." the answer goes on from there.
// {"measure": {"text", "question", "tokens", "seconds"}}: how fast it is here. It reads the text, no more than so many tokens or
// seconds, then the question, and writes sixteen tokens. Standard output, a line of JSON each:
//   {"ready": true, "context": n}             once the model is in memory
//   {"text": "..."}                           a piece of the answer
//   {"done": "stop" | "length" | "stopped", "in": n, "out": n}   the end: its own, no more room, or a line came
//   {"error": "too-long", "tokens": n, "context": n}             the conversation leaves no room for an answer
//   {"measured": {"tokens": n, "read": a second, "write": a second, "first": seconds, "words": "..."}}   ("first": the first
//                                             piece, read once before, uncounted: a card's programs are made then)
//   {"error": "..."}
// A line that comes during an answer stops it; one with no messages does nothing else. The end of the input ends the program.
#include "ggml-backend.h"
#include "ggml-cpu.h"
#include "llama.h"
#include "nlohmann/json.hpp"
#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <poll.h>
#include <string>
#include <vector>

using json = nlohmann::ordered_json;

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
    const char * path = nullptr, * keep = nullptr;
    int n_ctx = 4096, threads = 4, step = 128;
    for (int i = 1; i + 1 < argc; i += 2) {
        if (!strcmp(argv[i], "-m")) path = argv[i + 1];
        else if (!strcmp(argv[i], "-c")) n_ctx = atoi(argv[i + 1]);
        else if (!strcmp(argv[i], "-t")) threads = atoi(argv[i + 1]);
        else if (!strcmp(argv[i], "-b")) step = atoi(argv[i + 1]);
        else if (!strcmp(argv[i], "-k")) keep = argv[i + 1];
    }
    if (!path || n_ctx < 2 * ANSWER || threads < 1 || step < 1) {
        fputs("usage: llama-talk -m model.gguf [-c tokens] [-t threads] [-b tokens] [-k pattern]   (lines of JSON; !Angus runs it)\n", stderr);
        return 2;
    }
    std::ios::sync_with_stdio(false);
    llama_log_set([](enum ggml_log_level level, const char * text, void *) { if (level >= GGML_LOG_LEVEL_ERROR) fputs(text, stderr); }, nullptr);
    llama_backend_init();

    llama_model_params mp = llama_model_default_params();
    // (All of it on a card, if this program was given one: OSSYS_WEBGPU=0 says that it is not.)
    mp.n_gpu_layers = -1;
    llama_model_tensor_buft_override kept[] = { { keep, ggml_backend_cpu_buffer_type() }, { nullptr, nullptr } };
    if (keep) mp.tensor_buft_overrides = kept;
    // (Read once: OSSys's mmap of a file is a copy, so mapping it would hold it twice.)
    mp.load_mode = LLAMA_LOAD_MODE_NONE;
    llama_model * model = llama_model_load_from_file(path, mp);
    if (!model) { say({{"error", "the model could not be read"}}); return 1; }
    const llama_vocab * vocab = llama_model_get_vocab(model);
    llama_context_params cp = llama_context_default_params();
    cp.n_ctx = (uint32_t) n_ctx;
    cp.n_batch = cp.n_ubatch = (uint32_t) step;
    cp.n_threads = cp.n_threads_batch = threads;
    llama_context * ctx = llama_init_from_model(model, cp);
    if (!ctx) { say({{"error", "not enough memory for the model"}}); return 1; }
    // (Threads kept from one word to the next: without a pool llama.cpp makes them anew each time, and a thread here is a browser's worker:
    // a word then took twenty times as long.)
    ggml_threadpool_params pool_params = ggml_threadpool_params_default(threads);
    ggml_threadpool * pool = ggml_threadpool_new(&pool_params);
    if (pool) llama_attach_threadpool(ctx, pool, pool);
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

    using Said = std::vector<std::pair<std::string, std::string>>;
    // The conversation as the model is to have it, ending where its answer begins; "" if it cannot be put so.
    auto prompt_of = [&](const Said & said) {
        std::vector<llama_chat_message> chat;
        for (const auto & m : said) chat.push_back({ m.first.c_str(), m.second.c_str() });
        // (A model whose template the library does not know is spoken to in ChatML, the commonest.)
        const char * tmpl = llama_model_chat_template(model, nullptr);
        int n = tmpl ? llama_chat_apply_template(tmpl, chat.data(), chat.size(), true, nullptr, 0) : -1;
        if (n < 0) n = llama_chat_apply_template(tmpl = "chatml", chat.data(), chat.size(), true, nullptr, 0);
        std::string prompt((size_t) std::max(n, 0) + 1, 0);
        if (n > 0) llama_chat_apply_template(tmpl, chat.data(), chat.size(), true, prompt.data(), n + 1);
        prompt.resize((size_t) std::max(n, 0));
        return prompt;
    };
    auto tokens_of = [&](const std::string & text, bool start) {
        std::vector<llama_token> tokens(text.size() + 8);
        int n = 0;
        // (Too little room, and it says how much is wanted.)
        for (int again = 0; again < 2; again++) {
            n = llama_tokenize(vocab, text.data(), (int32_t) text.size(), tokens.data(), (int32_t) tokens.size(), start, true);
            if (n < 0) tokens.resize((size_t) -n);
        }
        tokens.resize((size_t) std::max(n, 0));
        return tokens;
    };
    auto piece_of = [&](llama_token t) {
        char buf[256];
        int got = llama_token_to_piece(vocab, t, buf, sizeof buf, 0, false);
        return std::string(buf, (size_t) std::max(got, 0));
    };

    auto measure = [&](const json & j) {
        auto now = [] { return std::chrono::duration<double>(std::chrono::steady_clock::now().time_since_epoch()).count(); };
        auto clear = [&] { llama_memory_seq_rm(llama_get_memory(ctx), 0, -1, -1); held.clear(); };
        const std::string question = j.at("question").get<std::string>();
        const double most = j.at("seconds").get<double>();
        const std::string whole_prompt = prompt_of({ { "user", j.at("text").get<std::string>() + "\n" + question } });
        size_t cut = whole_prompt.rfind(question);
        if (question.empty() || cut == std::string::npos) { say({{"error", "not a question"}}); return; }
        auto text = tokens_of(whole_prompt.substr(0, cut), true), tail = tokens_of(whole_prompt.substr(cut), false);
        int n = std::min<int>((int) text.size(), n_ctx - (int) tail.size() - 32), given = j.value("tokens", 0);
        if (given > 0) n = std::min(n, given);
        // (Clears what was held, and leaves nothing behind.)
        clear();
        auto failed = [&] { clear(); say({{"error", "the model stopped working"}}); };
        double from = now();
        if (n < 1 || !feed(text.data(), std::min(step, n))) return failed();
        llama_synchronize(ctx);
        const double first = now() - from;
        clear();
        int read = 0;
        for (from = now(); read < n && (read == 0 || now() - from < most); llama_synchronize(ctx)) {
                int some = std::min(step, n - read);
            if (!feed(text.data() + read, some)) return failed();
            read += some;
        }
        const double reading = now() - from;
        for (size_t at = 0; at < tail.size(); at += step) if (!feed(tail.data() + at, std::min<int>(step, (int) (tail.size() - at)))) return failed();
        llama_synchronize(ctx);
        llama_sampler_reset(sampler);
        std::string words;
        int wrote = 0;
        for (from = now(); wrote < 16 && (wrote < 2 || now() - from < most / 2); wrote++) {
                llama_token t = llama_sampler_sample(sampler, ctx, -1);
            // (An answer already over is gone on with: it is the time that counts, and the words are the same or not.)
            if (llama_vocab_is_eog(vocab, t)) words += " .";
            else words += piece_of(t);
            if (!feed(&t, 1)) return failed();
            llama_synchronize(ctx);
        }
        const double writing = now() - from;
        clear();
        say({{"measured", {{"tokens", read}, {"read", read / std::max(reading, 1e-6)}, {"write", wrote / std::max(writing, 1e-6)}, {"first", first}, {"words", words}}}});
    };

    std::string line;
    while (std::getline(std::cin, line)) {
        Said said;
        std::string begun;
        try {
            json j = json::parse(line);
            if (j.contains("measure")) { measure(j["measure"]); continue; }
            if (!j.contains("messages")) continue;
            begun = j.value("begun", "");
            for (const auto & m : j["messages"]) said.emplace_back(m.at("role").get<std::string>(), m.at("content").get<std::string>());
        } catch (const std::exception &) {
            say({{"error", "not a question"}});
            continue;
        }
        const std::string prompt = prompt_of(said);
        std::vector<llama_token> tokens;
        if (!prompt.empty()) tokens = tokens_of(prompt, true);
        if (tokens.empty()) { say({{"error", "not a question"}}); continue; }
        const std::vector<llama_token> before = begun.empty() ? std::vector<llama_token>() : tokens_of(begun, false);
        tokens.insert(tokens.end(), before.begin(), before.end());
        const int n = (int) tokens.size();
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
            else failed = !feed(tokens.data() + held.size(), std::min<int>(step, (int) (tokens.size() - held.size())));
        }
        llama_sampler_reset(sampler);
        for (llama_token t : before) llama_sampler_accept(sampler, t);
        std::string piece;
        int out = 0;
        while (!end && !failed) {
            llama_token t = llama_sampler_sample(sampler, ctx, -1);
            if (llama_vocab_is_eog(vocab, t)) { end = "stop"; break; }
            piece += piece_of(t);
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
    if (pool) ggml_threadpool_free(pool);
    llama_model_free(model);
    return 0;
}
