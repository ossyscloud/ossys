// build: -pthread
// Threads with the C++ library (ossys-c++ -pthread: the threaded
// flavour): std::thread and join, a mutex and a condition variable, atomics,
// thread_local with a destructor, std::async and futures, std::call_once, a shared mutex. Built
// again with exceptions on as threads-eh (which includes this file), when it also throws and
// catches inside a thread and carries an exception across a future.
#include <atomic>
#include <condition_variable>
#include <cstdio>
#include <deque>
#include <future>
#include <mutex>
#include <numeric>
#include <shared_mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

struct Tracked {
  int id = 0;
  ~Tracked() { if (id) std::printf("  thread_local of thread %d destroyed\n", id); }
};
static thread_local Tracked tracked;
static thread_local int counter = 100;

int main() {
  std::setvbuf(stdout, nullptr, _IOLBF, 0);
  std::printf("threads: %s\n", std::thread::hardware_concurrency() > 0 ? "hardware_concurrency known" : "hardware_concurrency 0");

  // std::thread, join, a thread_local per thread (and its destructor at the thread's end).
  {
    int seen = 0;
    std::thread t([&] { tracked.id = 1; counter += 1; seen = counter; });
    t.join();
    std::printf("thread joined: it saw %d, main still has %d\n", seen, counter);
  }

  // Atomics from four threads.
  {
    std::atomic<long> total{0};
    std::atomic_flag flag;
    std::vector<std::thread> ts;
    for (int i = 0; i < 4; i++) ts.emplace_back([&] { for (int k = 0; k < 10000; k++) total.fetch_add(1, std::memory_order_relaxed); });
    for (auto &t : ts) t.join();
    std::printf("atomic total: %ld, flag first set: %d\n", total.load(), !flag.test_and_set());
  }

  // A mutex and a condition variable: a producer and a consumer.
  {
    std::mutex m;
    std::condition_variable cv;
    std::deque<int> queue;
    bool done = false;
    long sum = 0;
    std::thread consumer([&] {
      std::unique_lock lock(m);
      for (;;) {
        cv.wait(lock, [&] { return !queue.empty() || done; });
        while (!queue.empty()) { sum += queue.front(); queue.pop_front(); }
        if (done) break;
      }
    });
    for (int i = 1; i <= 100; i++) {
      { std::lock_guard lock(m); queue.push_back(i); }
      cv.notify_one();
    }
    { std::lock_guard lock(m); done = true; }
    cv.notify_one();
    consumer.join();
    std::printf("producer and consumer: sum %ld\n", sum);
    // A timed wait that times out.
    std::unique_lock lock(m);
    bool woke = cv.wait_for(lock, std::chrono::milliseconds(20), [] { return false; });
    std::printf("timed wait: %s\n", woke ? "woken" : "timed out");
  }

  // std::async and futures, a promise set from another thread.
  {
    std::vector<std::future<int>> parts;
    for (int i = 0; i < 3; i++) parts.push_back(std::async(std::launch::async, [i] { return (i + 1) * 10; }));
    int total = 0;
    for (auto &f : parts) total += f.get();
    std::promise<std::string> p;
    std::future<std::string> f = p.get_future();
    std::thread t([&p] { p.set_value("from a promise"); });
    std::printf("async total: %d, %s\n", total, f.get().c_str());
    t.join();
    auto deferred = std::async(std::launch::deferred, [] { return 7; });
    std::printf("deferred: %d\n", deferred.get());
  }

  // std::call_once from four threads.
  {
    std::once_flag once;
    std::atomic<int> calls{0};
    std::vector<std::thread> ts;
    for (int i = 0; i < 4; i++) ts.emplace_back([&] { std::call_once(once, [&] { calls++; }); });
    for (auto &t : ts) t.join();
    std::printf("call_once ran %d time(s)\n", calls.load());
  }

  // A shared mutex: readers together, a writer alone.
  {
    std::shared_mutex sm;
    int value = 0;
    std::atomic<int> reads{0};
    std::thread w([&] { std::unique_lock lock(sm); value = 42; });
    w.join();
    std::vector<std::thread> rs;
    for (int i = 0; i < 3; i++) rs.emplace_back([&] { std::shared_lock lock(sm); if (value == 42) reads++; });
    for (auto &t : rs) t.join();
    std::printf("shared mutex: %d readers saw it\n", reads.load());
  }

#if __cpp_exceptions
  // Thrown and caught inside a thread, with a destructor run on the way.
  {
    std::string caught;
    std::thread t([&] {
      tracked.id = 2;
      try {
        Tracked local{3};
        throw std::runtime_error("inside the thread");
      } catch (const std::exception &e) {
        caught = e.what();
      }
    });
    t.join();
    std::printf("caught in the thread: %s\n", caught.c_str());
  }
  // Carried across: from std::async, and from a promise set in another thread.
  {
    auto f = std::async(std::launch::async, []() -> int { throw std::out_of_range("thrown by the task"); });
    try { (void)f.get(); std::printf("not thrown\n"); } catch (const std::out_of_range &e) { std::printf("carried by the future: %s\n", e.what()); }
    std::promise<int> p;
    auto g = p.get_future();
    std::thread t([&p] {
      try { throw 17; } catch (...) { p.set_exception(std::current_exception()); }
    });
    t.join();
    try { (void)g.get(); } catch (int n) { std::printf("carried by the promise: %d\n", n); }
    // The library's own: a promise's future asked for twice.
    try { (void)p.get_future(); } catch (const std::future_error &e) { std::printf("future_error: %s\n", e.code() == std::future_errc::future_already_retrieved ? "already retrieved" : "other"); }
  }
#endif
  std::printf("done\n");
  return 0;
}
