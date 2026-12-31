// llama-talk (/usr/bin/llama-talk): a language model held in memory for a conversation, for !Angus (ADR 0170). OSSys's
// own (BSD-3-Clause), linked with llama.cpp's library.
//
//   llama-talk -m model.gguf [-c tokens] [-t threads] [-b tokens]
//
// -b: tokens read at a time: few by the processor, so that a long text is soon given up when a line comes; a graphics card
// wants more.
//
// Standard input: a line of JSON for each question, the whole conversation, {"messages": [{"role", "content"}, ...]}.
// What of it is the same as last time is not read again. With "begun": "..." the answer goes on from there.
// {"measure": {"text", "question", "tokens", "seconds", "follow"}}: how fast it is here. It reads the text, no more than so many
// tokens or seconds, then the question, and writes up to 64 tokens. With "follow" (the "wrote" of the other of processor and
// card) it is given those tokens in place of its own, and says of each by how much another had the better score with it.
// {"times": {"text", "read", "write"}}: where the time goes by the card, for a program started with OSSYS_WEBGPU_TIMES=1 (docs/ref/graphics.md): so many
// tokens of the text read, so many written after them, and some of both again with each shader timed by itself.
// The conversation is put as the model's own template has it, told not to think first.
// With "tools": [{"name", "description", "parameters": a JSON Schema}, ...] (ADR 0194) the model may ask for one of them, by its own template,
// llama.cpp's grammar for it and llama.cpp's reader of what it writes; the messages may then hold what it asked for before, {"role":
// "assistant", "content", "calls": [{"id", "name", "arguments": "..."}]}, and what came of it, {"role": "tool", "id", "name", "content"}. No text of a
// message is then taken for one of the template's marks. Without "tools" all is as if there were no such thing.
// {"way": n}: from now on the card multiplies many columns in the way of that number (ggml_webgpu_ways; 0 is upstream's): {"way": its name, or null}
// "llama-talk --compare" needs no model: it times each way with made-up tables, 512 columns at a time, for `ask --compare`.
// {"fit": "...", "tokens": n}: how much of a text is n tokens. Standard output, a line of JSON each:
//   {"ready": true, "context": n}             once the model is in memory
//   {"text": "..."}                           a piece of the answer
//   {"done": "stop" | "length" | "stopped", "in": n, "out": n}   the end: its own, no more room, or a line came
//   {"done": "calls", "calls": [{"name", "arguments": "..."}], "in": n, "out": n}   the end: it asks for these. (Nothing is done here.)
//   {"done": "unread", "in": n, "out": n}     the end: it asked for something in a way that could not be read
//   {"fits": characters, "tokens": n}         how many of the text's first characters are no more than was said, and how many tokens all of it is
//   {"error": "too-long", "tokens": n, "context": n}             the conversation leaves no room for an answer
//   {"measured": {"tokens": n, "read": a second, "write": a second, "first": seconds, "words": "...",
//                 "wrote": [token, ...], "gaps": [score, ...]}}   ("first": the first piece, read once before, uncounted: a card's programs are
//                                             made then; "gaps": 0 where its own choice was the same)
//   {"timed": {"reading": {...}, "writing": {...}}}   (each: "tokens", "ms", what webgpu/ossys.h names, "stage": [ms, ...], "shaders": "ms count name\n...", for "shaders_tokens")
//   {"error": "..."}
// A line that comes during an answer stops it; one with no messages does nothing else. The end of the input ends the program.
#include "chat.h"
#include "ggml-backend.h"
#include "ggml-cpu.h"
#include "ggml-alloc.h"
#include "ggml-webgpu.h"
#include "llama.h"
#include "nlohmann/json.hpp"
#include "sampling.h"
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <poll.h>
#include <string>
#include <vector>
#include <webgpu/ossys.h>

using json = nlohmann::ordered_json;

// Room kept for an answer.
static const int ANSWER = 512;
// Tokens written to be timed, and compared with the other's: the first so many one at a time, as in an answer.
static const int WRITTEN = 64, SINGLY = 16;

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

// Each way of multiplying a quantized table by 512 columns, timed on this card, and how far its sums are from those of the way now used.
static int compare() {
    using clock = std::chrono::steady_clock;
    ggml_backend_dev_t dev = nullptr;
    for (size_t i = 0; i < ggml_backend_dev_count(); i++) {
        if (ggml_backend_dev_type(ggml_backend_dev_get(i)) != GGML_BACKEND_DEVICE_TYPE_CPU) dev = ggml_backend_dev_get(i);
    }
    ggml_backend_t card = dev ? ggml_backend_dev_init(dev, nullptr) : nullptr;
    if (!card) { fputs("there is no graphics card here\n", stderr); return 1; }
    const int64_t K = 2048, M = 4096, N = 512, MADE = 64;
    const int NODES = 4, ROUNDS = 5;
    const ggml_type types[] = {GGML_TYPE_Q4_K, GGML_TYPE_Q5_K, GGML_TYPE_Q6_K, GGML_TYPE_Q4_0};
    std::vector<const char *> ways;
    while (const char * name = ggml_backend_webgpu_way((int) ways.size())) ways.push_back(name);
    std::vector<std::vector<double>> ms(ways.size()), off(ways.size());
    uint32_t seed = 1;
    auto number = [&] { float x = 0; for (int i = 0; i < 4; i++) { seed = seed * 1664525u + 1013904223u; x += (float) (seed >> 8) / 16777216.0f - 0.5f; } return x; };
    std::vector<float> made((size_t) (K * MADE)), columns((size_t) (K * N)), first((size_t) (M * N)), sums((size_t) (M * N));
    for (float & x : made) x = 0.05f * number();
    for (float & x : columns) x = 3.0f * number();
    for (ggml_type type : types) {
        // (Few rows are made, and repeated: rounding a table takes the processor long.)
        const size_t row = ggml_row_size(type, K);
        std::vector<char> few(row * MADE), table(row * M);
        ggml_quantize_chunk(type, made.data(), few.data(), 0, MADE, K, nullptr);
        for (int64_t i = 0; i < M; i += MADE) memcpy(table.data() + row * i, few.data(), few.size());
        ggml_init_params ip = {ggml_tensor_overhead() * 16 + ggml_graph_overhead(), nullptr, true};
        ggml_context * g = ggml_init(ip);
        ggml_tensor * w = ggml_new_tensor_2d(g, type, K, M), * x = ggml_new_tensor_2d(g, GGML_TYPE_F32, K, N), * y = nullptr;
        ggml_cgraph * graph = ggml_new_graph(g);
        for (int i = 0; i < NODES; i++) ggml_build_forward_expand(graph, y = ggml_mul_mat(g, w, x));
        ggml_backend_buffer_t room = ggml_backend_alloc_ctx_tensors(g, card);
        if (!room) { fputs("not enough memory on the graphics card\n", stderr); return 1; }
        ggml_backend_tensor_set(w, table.data(), 0, table.size());
        ggml_backend_tensor_set(x, columns.data(), 0, columns.size() * sizeof(float));
        std::vector<std::vector<double>> took(ways.size());
        for (int round = -1; round < ROUNDS; round++) {
            for (size_t i = 0; i < ways.size(); i++) {
                ggml_backend_webgpu_way((int) i);
                const auto from = clock::now();
                if (ggml_backend_graph_compute(card, graph) != GGML_STATUS_SUCCESS) { fputs("the graphics card failed\n", stderr); return 1; }
                if (round >= 0) { took[i].push_back(std::chrono::duration<double, std::milli>(clock::now() - from).count() / NODES); continue; }
                // (The first time its program is made, and its sums are looked at.)
                std::vector<float> & to = i ? sums : first;
                ggml_backend_tensor_get(y, to.data(), 0, to.size() * sizeof(float));
                double wrong = 0, all = 0;
                for (size_t j = 0; j < to.size(); j++) { wrong += ((double) to[j] - first[j]) * ((double) to[j] - first[j]); all += (double) first[j] * first[j]; }
                off[i].push_back(all > 0 ? sqrt(wrong / all) : NAN);
            }
        }
        for (size_t i = 0; i < ways.size(); i++) { std::sort(took[i].begin(), took[i].end()); ms[i].push_back(took[i][ROUNDS / 2]); }
        ggml_backend_buffer_free(room);
        ggml_free(g);
        fputc('.', stderr);
    }
    fputc('\n', stderr);
    printf("%-22s", "ms a table");
    for (ggml_type type : types) printf("%8s", ggml_type_name(type));
    printf("   sums apart, %% at most\n");
    for (size_t i = 0; i < ways.size(); i++) {
        printf("%-3zu%-19s", i, ways[i]);
        for (double x : ms[i]) printf("%8.2f", x);
        double worst = 0;
        for (double x : off[i]) worst = std::isnan(worst) || x <= worst ? worst : x;
        printf("   %.4f\n", 100 * worst);
    }
    ggml_backend_free(card);
    return 0;
}

int main(int argc, char ** argv) {
    const char * path = nullptr;
    int n_ctx = 4096, threads = 4, step = 128;
    for (int i = 1; i + 1 < argc; i += 2) {
        if (!strcmp(argv[i], "-m")) path = argv[i + 1];
        else if (!strcmp(argv[i], "-c")) n_ctx = atoi(argv[i + 1]);
        else if (!strcmp(argv[i], "-t")) threads = atoi(argv[i + 1]);
        else if (!strcmp(argv[i], "-b")) step = atoi(argv[i + 1]);
    }
    if (argc == 2 && !strcmp(argv[1], "--compare")) return compare();
    if (!path || n_ctx < 2 * ANSWER || threads < 1 || step < 1) {
        fputs("usage: llama-talk -m model.gguf [-c tokens] [-t threads] [-b tokens]   (lines of JSON; !Angus runs it)\n", stderr);
        return 2;
    }
    std::ios::sync_with_stdio(false);
    llama_log_set([](enum ggml_log_level level, const char * text, void *) { if (level >= GGML_LOG_LEVEL_ERROR) fputs(text, stderr); }, nullptr);
    llama_backend_init();

    llama_model_params mp = llama_model_default_params();
    // (All of it on a card, if this program was given one: OSSYS_WEBGPU=0 says that it is not.)
    mp.n_gpu_layers = -1;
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
    auto feed = [&](const llama_token * t, int n, bool all = false) {
        llama_batch_ext_clear(batch);
        for (int i = 0; i < n; i++) {
            int32_t at = llama_batch_ext_add_token(batch, 0, t[i]);
            llama_pos pos = (llama_pos) held.size() + i;
            llama_batch_ext_set_pos(batch, at, &pos);
        }
        for (int i = all ? 0 : n - 1; i < n; i++) llama_batch_ext_set_output_logits(batch, i, true);
        if (llama_process(ctx, LLAMA_PROCESS_TYPE_DECODE, batch) != 0) return false;
        held.insert(held.end(), t, t + n);
        return true;
    };

    // (A model without a template is spoken to in ChatML, the commonest.)
    common_chat_templates_ptr templates;
    try {
        templates = common_chat_templates_init(model, "");
    } catch (const std::exception & e) {
        say({{"error", std::string("the model's template could not be read: ") + e.what()}});
        return 1;
    }
    using Said = std::vector<std::pair<std::string, std::string>>;
    // The conversation as the model is to have it, ending where its answer begins; "" if it cannot be put so.
    auto prompt_of = [&](const Said & said) {
        common_chat_templates_inputs in;
        in.enable_thinking = false;
        for (const auto & m : said) {
            common_chat_msg one;
            one.role = m.first;
            one.content = m.second;
            in.messages.push_back(one);
        }
        std::string prompt;
        try {
            prompt = common_chat_templates_apply(templates.get(), in).prompt.str();
        } catch (const std::exception & e) {
            fprintf(stderr, "the model's template: %s\n", e.what());
        }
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

    // The state of a model that cannot go back to an earlier token (its memory is no list of tokens), as it was after so many: what the tools take
    // to read is kept so between questions, and a question's between its actions. Empty for any other model.
    struct Mark { std::vector<llama_token> tokens; std::vector<uint8_t> state; };
    Mark marks[2];
    const bool marked = llama_model_is_recurrent(model) || llama_model_is_hybrid(model);
    auto keep_mark = [&](Mark & m) {
        m.state.resize(llama_state_seq_get_size_ext(ctx, 0, LLAMA_STATE_SEQ_FLAGS_PARTIAL_ONLY));
        if (llama_state_seq_get_data_ext(ctx, m.state.data(), m.state.size(), 0, LLAMA_STATE_SEQ_FLAGS_PARTIAL_ONLY) == m.state.size()) m.tokens = held;
        else m = {};
    };
    auto common = [](const std::vector<llama_token> & a, const std::vector<llama_token> & b) {
        return (size_t) (std::mismatch(a.begin(), a.begin() + (long) std::min(a.size(), b.size()), b.begin()).first - a.begin());
    };

    // A conversation in which the model may ask for tools. What it is to read, and `read` of what it writes.
    struct Offer { std::unique_ptr<common_chat_session> session; common_sampler_ptr choose; std::vector<llama_token> tokens; size_t first = 0; };
    auto offer_of = [&](const json & j) {
        common_chat_templates_inputs in;
        in.enable_thinking = false;
        in.reasoning_format = COMMON_REASONING_FORMAT_DEEPSEEK;     // (what it thinks all the same is told from what it says)
        for (const auto & t : j.at("tools")) in.tools.push_back({ t.at("name").get<std::string>(), t.at("description").get<std::string>(), t.at("parameters").dump() });
        for (const auto & m : j.at("messages")) {
            common_chat_msg one;
            one.role = m.at("role").get<std::string>();
            one.content = m.value("content", "");
            for (const auto & c : m.value("calls", json::array())) one.tool_calls.push_back({ c.at("name").get<std::string>(), c.at("arguments").get<std::string>(), c.at("id").get<std::string>() });
            if (one.role == "tool") { one.tool_call_id = m.at("id").get<std::string>(); one.tool_name = m.at("name").get<std::string>(); }
            in.messages.push_back(one);
        }
        auto put = [&](const common_chat_prompt & prompt) {
            std::vector<llama_token> tokens;
            if (llama_vocab_get_add_bos(vocab)) tokens.push_back(llama_vocab_bos(vocab));
            for (const auto & part : prompt.parts) {
                auto some = common_tokenize(vocab, part.text, false, !part.is_input());
                tokens.insert(tokens.end(), some.begin(), some.end());
            }
            return tokens;
        };
        Offer o;
        o.session = std::make_unique<common_chat_session>(templates.get(), vocab, in);
        o.tokens = put(o.session->prompt());
        common_params_sampling how;
        how.samplers = { COMMON_SAMPLER_TYPE_PENALTIES, COMMON_SAMPLER_TYPE_TEMPERATURE };
        how.temp = 0.0f;
        how.penalty_last_n = 128;
        how.penalty_repeat = 1.05f;
        o.session->apply_sampling(how);
        o.choose.reset(common_sampler_init(model, how));
        if (marked && in.messages.size() > 1) {
            // (How much is the same whatever is asked: the instructions and the tools.)
            in.messages.resize(2);
            in.messages[1] = {};
            in.messages[1].role = "user";
            in.messages[1].content = "?";
            o.first = common(o.tokens, put(common_chat_session(templates.get(), vocab, in).prompt()));
        }
        return o;
    };

    std::vector<llama_token_data> choices;
    auto measure = [&](const json & j) {
        auto now = [] { return std::chrono::duration<double>(std::chrono::steady_clock::now().time_since_epoch()).count(); };
        auto clear = [&] { llama_memory_seq_rm(llama_get_memory(ctx), 0, -1, -1); held.clear(); };
        const std::string question = j.at("question").get<std::string>();
        const double most = j.at("seconds").get<double>();
        const std::string whole_prompt = prompt_of({ { "user", j.at("text").get<std::string>() + "\n" + question } });
        size_t cut = whole_prompt.rfind(question);
        if (question.empty() || cut == std::string::npos) { say({{"error", "not a question"}}); return; }
        auto text = tokens_of(whole_prompt.substr(0, cut), true), tail = tokens_of(whole_prompt.substr(cut), false);
        int n = std::min<int>((int) text.size(), n_ctx - (int) tail.size() - WRITTEN), given = j.value("tokens", 0);
        const std::vector<llama_token> follow = j.value("follow", std::vector<llama_token>());
        for (llama_token t : follow) if (t < 0 || t >= llama_vocab_n_tokens(vocab)) { say({{"error", "not a question"}}); return; }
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
        std::vector<llama_token> wrote;
        std::vector<double> gaps;
        // The likeliest token by the scores at `at`, as in an answer; what follows it is `forced`, if that is a token.
        auto choose = [&](int at, llama_token forced) {
            const float * scores = llama_get_logits_ith(ctx, at);
            const int size = llama_vocab_n_tokens(vocab);
            choices.resize((size_t) size);
            for (llama_token t = 0; t < size; t++) choices[(size_t) t] = { t, scores[t], 0.0f };
            llama_token_data_array list = { choices.data(), choices.size(), -1, false };
            // (The scores with what the sampler does to those just used; it may reorder them.)
            llama_sampler_apply(sampler, &list);
            llama_token own = list.selected >= 0 ? list.data[list.selected].id : 0, next = forced >= 0 ? forced : own;
            float best = 0, given = 0;
            for (size_t i = 0; i < list.size; i++) {
                if (list.data[i].id == own) best = list.data[i].logit;
                if (list.data[i].id == next) given = list.data[i].logit;
            }
            // (Scores that are no numbers, of a card that spoils them, are as far off as can be.)
            const double gap = own == next ? 0.0 : (double) best - (double) given;
            gaps.push_back(std::isfinite(best) && gap >= 0 && gap < 1000 ? std::round(gap * 100) / 100 : 1000.0);
            llama_sampler_accept(sampler, next);
            wrote.push_back(next);
            words += piece_of(next);
            return next;
        };
        // (The processor's own answer ends where it ends, or the time does; but two tokens at least are timed.)
        const size_t most_wrote = follow.empty() ? WRITTEN : std::min<size_t>(follow.size(), SINGLY);
        for (from = now(); wrote.size() < most_wrote && (wrote.size() < 2 || now() - from < most); ) {
            llama_token t = choose(-1, follow.empty() ? -1 : follow[wrote.size()]);
            if (!feed(&t, 1)) return failed();
            llama_synchronize(ctx);
            if (follow.empty() && llama_vocab_is_eog(vocab, t) && wrote.size() >= 2) break;
        }
        const int timed = (int) wrote.size();
        const double writing = now() - from;
        // The rest of what is followed is read at once: the choice after each token of it is what is looked at.
        if (wrote.size() < follow.size()) {
            const std::vector<llama_token> rest(follow.begin() + (long) wrote.size(), follow.end());
            choose(-1, rest[0]);
            for (size_t at = 0; at + 1 < rest.size(); ) {
                const int some = std::min<int>(step, (int) (rest.size() - 1 - at));
                if (!feed(rest.data() + at, some, true)) return failed();
                for (int i = 0; i < some; i++) choose(i, rest[at + (size_t) i + 1]);
                at += (size_t) some;
            }
        }
        clear();
        say({{"measured", {{"tokens", read}, {"read", read / std::max(reading, 1e-6)}, {"write", timed / std::max(writing, 1e-6)}, {"first", first}, {"words", words}, {"wrote", wrote}, {"gaps", gaps}}}});
    };

    auto times = [&](const json & j) {
        auto now = [] { return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now().time_since_epoch()).count(); };
        std::vector<llama_token> text = tokens_of(j.at("text").get<std::string>(), true);
        const int read = std::min(j.at("read").get<int>(), n_ctx / 2), write = std::clamp(j.at("write").get<int>(), 1, 256);
        while (!text.empty() && (int) text.size() < read) text.insert(text.end(), text.begin(), text.begin() + (long) std::min(text.size(), (size_t) read - text.size()));
        struct ossysWebGPUTimes t;
        std::vector<char> shaders(4096);
        if ((int) text.size() < read || read < 1 || !ossysWebGPUTimesRead(&t, nullptr, 0, false)) { say({{"error", "nothing is measured here"}}); return; }
        bool failed = false;
        auto reading = [&] {
            llama_memory_seq_rm(llama_get_memory(ctx), 0, -1, -1);
            held.clear();
            llama_sampler_reset(sampler);
            for (int at = 0; at < read && !failed; at += step) {
                ossysWebGPUTimesStage(OSSYS_WEBGPU_BEFORE);
                failed = !feed(text.data() + at, std::min(step, read - at));
                llama_synchronize(ctx);
            }
        };
        auto writing = [&](int n) {
            for (int i = 0; i < n && !failed; i++) {
                ossysWebGPUTimesStage(OSSYS_WEBGPU_OWN);
                llama_token next = llama_sampler_sample(sampler, ctx, -1);
                piece_of(next);
                ossysWebGPUTimesStage(OSSYS_WEBGPU_BEFORE);
                failed = !feed(&next, 1);
                llama_synchronize(ctx);
            }
        };
        // Once unmeasured: the card's programs are made then. Then each alone.
        reading();
        writing(4);
        json out;
        auto measured = [&](int tokens, auto && work, bool apart) {
            ossysWebGPUTimesRead(&t, nullptr, 0, apart);
            const double from = now();
            work();
            const double ms = now() - from;
            ossysWebGPUTimesRead(&t, shaders.data(), shaders.size(), false);
            json m = {{"tokens", tokens}, {"ms", ms}};
#define PUT(name) m[#name] = t.name;
            PUT(wakes) PUT(busy) PUT(replay) PUT(submitting) PUT(groups) PUT(writing) PUT(commands) PUT(submits) PUT(dispatches) PUT(groups_made) PUT(writes) PUT(write_bytes) PUT(waits)
            PUT(read_bytes) PUT(waited) PUT(copying) PUT(ring_bytes) PUT(card_busy) PUT(card_idle) PUT(card_passes) PUT(asked)
            m["stage"] = std::vector<double>(t.stage, t.stage + OSSYS_WEBGPU_STAGES);
            return m;
        };
        out["reading"] = measured(read, reading, false);
        out["writing"] = measured(write, [&] { writing(write); }, false);
        const int few = std::min(write, 16);
        json by = measured(few, [&] { writing(few); }, true);
        out["writing"]["shaders"] = shaders.data(); out["writing"]["shaders_tokens"] = few;
        by = measured(read, reading, true);
        out["reading"]["shaders"] = shaders.data(); out["reading"]["shaders_tokens"] = read;
        llama_memory_seq_rm(llama_get_memory(ctx), 0, -1, -1);
        held.clear();
        if (failed) say({{"error", "the model stopped working"}});
        else say({{"timed", out}});
    };

    std::string line;
    while (std::getline(std::cin, line)) {
        Said said;
        std::string begun;
        Offer offer;
        try {
            json j = json::parse(line);
            if (j.contains("measure")) { measure(j["measure"]); continue; }
            if (j.contains("times")) { times(j["times"]); continue; }
            if (j.contains("way")) { const char * name = ggml_backend_webgpu_way(j["way"].get<int>()); say({{"way", name ? json(name) : json()}}); continue; }
            if (j.contains("fit")) {
                const std::string text = j["fit"].get<std::string>();
                const std::vector<llama_token> tokens = tokens_of(text, false);
                const size_t most = (size_t) std::max(0, j.at("tokens").get<int>());
                std::string some = tokens.size() <= most ? text : "";
                if (some.empty()) for (size_t i = 0; i < std::min(most, tokens.size()); i++) some += piece_of(tokens[i]);
                some.resize(whole(some));
                say({{"fits", std::count_if(some.begin(), some.end(), [](char c) { return ((unsigned char) c & 0xc0) != 0x80; })}, {"tokens", tokens.size()}});
                continue;
            }
            if (!j.contains("messages")) continue;
            begun = j.value("begun", "");
            if (j.contains("tools")) offer = offer_of(j);
            else for (const auto & m : j["messages"]) said.emplace_back(m.at("role").get<std::string>(), m.at("content").get<std::string>());
        } catch (const std::exception & e) {
            if (json::accept(line)) fprintf(stderr, "a question: %s\n", e.what());
            say({{"error", "not a question"}});
            continue;
        }
        std::vector<llama_token> tokens = offer.tokens;
        if (!offer.session) {
            const std::string prompt = prompt_of(said);
            if (!prompt.empty()) tokens = tokens_of(prompt, true);
        }
        if (tokens.empty()) { say({{"error", "not a question"}}); continue; }
        const std::vector<llama_token> before = begun.empty() ? std::vector<llama_token>() : tokens_of(begun, false);
        tokens.insert(tokens.end(), before.begin(), before.end());
        const int n = (int) tokens.size();
        if (n + ANSWER > n_ctx) { say({{"error", "too-long"}, {"tokens", n}, {"context", n_ctx}}); continue; }

        // What is held already is kept as far as it is the same (but the last token, whose answer is wanted).
        size_t same = 0;
        while (same < held.size() && same + 1 < tokens.size() && held[same] == tokens[same]) same++;
        if (marked && offer.session && same < held.size()) {
            // (It can only go back to where its state was kept: the furthest that still fits.)
            Mark * best = nullptr;
            for (Mark & m : marks)
                if (!m.tokens.empty() && m.tokens.size() < tokens.size() && common(m.tokens, tokens) == m.tokens.size() && common(m.tokens, held) == m.tokens.size() && (!best || m.tokens.size() > best->tokens.size())) best = &m;
            if (best && llama_state_seq_set_data_ext(ctx, best->state.data(), best->state.size(), 0, LLAMA_STATE_SEQ_FLAGS_PARTIAL_ONLY) == best->state.size()) same = best->tokens.size();
        }
        if (!llama_memory_seq_rm(llama_get_memory(ctx), 0, (llama_pos) same, -1)) {
            llama_memory_seq_rm(llama_get_memory(ctx), 0, -1, -1);
            same = 0;
        }
        held.resize(same);
        const char * end = nullptr;
        bool failed = false;
        while (held.size() < tokens.size() && !end && !failed) {
            if (line_waits()) end = "stopped";
            else {
                size_t to = std::min(tokens.size(), held.size() + (size_t) step);
                if (marked && offer.session) {
                    for (size_t stop : { offer.first, (size_t) n - 1 }) if (held.size() < stop && stop < to) to = stop;
                }
                failed = !feed(tokens.data() + held.size(), (int) (to - held.size()));
                if (!failed && marked && offer.session) {
                    if (held.size() == offer.first && offer.first) keep_mark(marks[0]);
                    if (held.size() == (size_t) n - 1) keep_mark(marks[1]);
                }
            }
        }
        if (offer.session) {
            // As below, but that what it writes is read as it comes: what it says is given, and what it asks for once it is whole.
            std::string given;
            json calls = json::array();
            int out = 0;
            bool unread = false;
            auto heard = [&](const common_chat_msg & m, bool last) {
                const size_t w = last ? m.content.size() : whole(m.content);
                if (w > given.size() && !m.content.compare(0, given.size(), given)) {
                    if (out > 0) say({{"text", m.content.substr(given.size(), w - given.size())}});
                    given = m.content.substr(0, w);
                }
            };
            common_chat_input some;
            auto last = std::chrono::steady_clock::now();
            try {
                if (!begun.empty()) {
                    for (llama_token t : before) { common_sampler_accept(offer.choose.get(), t, true); some.append(common_token_to_piece(vocab, t), t); }
                    heard(offer.session->feed(some), false);
                    some = {};
                }
                while (!end && !failed) {
                    llama_token t = common_sampler_sample(offer.choose.get(), ctx, -1);
                    common_sampler_accept(offer.choose.get(), t, true);
                    if (llama_vocab_is_eog(vocab, t)) { end = "stop"; break; }
                    some.append(common_token_to_piece(vocab, t), t);
                    out++;
                    // (All of it is read again each time, so not at every token.)
                    if (std::chrono::steady_clock::now() - last > std::chrono::milliseconds(100)) {
                        heard(offer.session->feed(some), false);
                        some = {};
                        last = std::chrono::steady_clock::now();
                    }
                    if ((int) held.size() + 1 >= n_ctx) end = "length";
                    else if (line_waits()) end = "stopped";
                    else failed = !feed(&t, 1);
                }
                if (end && !strcmp(end, "stop")) {
                    const common_chat_msg & m = offer.session->finish(some);
                    heard(m, true);
                    for (const auto & c : m.tool_calls) calls.push_back({{"name", c.name}, {"arguments", c.arguments}});
                } else if (end) {
                    heard(offer.session->feed(some), false);
                }
            } catch (const std::exception & e) {
                // (What it wrote is neither words nor something asked for as its template has it.)
                fprintf(stderr, "what the model wrote: %s\n", e.what());
                unread = true;
            }
            if (failed) say({{"error", "the model stopped working"}});
            else if (unread) say({{"done", "unread"}, {"in", n}, {"out", out}});
            else if (!calls.empty()) say({{"done", "calls"}, {"calls", calls}, {"in", n}, {"out", out}});
            else say({{"done", end}, {"in", n}, {"out", out}});
            continue;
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
