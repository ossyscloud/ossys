// A compact tour of what a C++ port leans on: the library (string, vector, map, sort,
// unique_ptr, string and file streams), the language runtime (a static local, virtual functions,
// dynamic_cast, global constructors and destructors) and what OSSys does by Asyncify (setjmp and
// longjmp, fork). Built without exceptions.
#include <algorithm>
#include <csetjmp>
#include <cstdio>
#include <fstream>
#include <iostream>
#include <map>
#include <memory>
#include <sstream>
#include <string>
#include <vector>
#include <sys/wait.h>
#include <unistd.h>

struct Shape {
  virtual ~Shape() {}
  virtual int area() const = 0;
  virtual std::string name() const = 0;
};
struct Square : Shape {
  int side;
  explicit Square(int s) : side(s) {}
  int area() const override { return side * side; }
  std::string name() const override { return "square"; }
};
struct Rect : Shape {
  int w, h;
  Rect(int w, int h) : w(w), h(h) {}
  int area() const override { return w * h; }
  std::string name() const override { return "rect"; }
};

static int top;
struct Global {
  Global() { std::puts("global constructed"); }
  ~Global() { std::printf("global destroyed in the %s\n", getpid() == top ? "parent" : "child"); }
} global;

static int &counter() {
  static int n = (std::puts("static local initialised"), 40);
  return n;
}

static std::jmp_buf jump;
static void deep(int n) {
  std::string kept = "frame " + std::to_string(n);   // (never destroyed: longjmp runs no destructors)
  if (n == 0) std::longjmp(jump, 7);
  deep(n - 1);
  std::puts(kept.c_str());
}

int main() {
  top = getpid();

  std::string s = "the quick brown fox";
  s += " jumps";
  std::cout << "string: " << s.substr(4, 5) << ", " << s.size() << " characters, find " << s.find("fox") << '\n';

  std::vector<int> v{5, 3, 8, 1, 9, 2, 7, 4};
  std::sort(v.begin(), v.end());
  v.erase(std::remove_if(v.begin(), v.end(), [](int x) { return x % 2 == 0; }), v.end());
  std::cout << "vector:";
  for (int x : v) std::cout << ' ' << x;
  std::cout << '\n';

  std::map<std::string, std::vector<int>> m;
  std::istringstream words("pear apple fig apple pear apple");
  std::string word;
  for (int i = 0; words >> word; i++) m[word].push_back(i);
  for (const auto &[key, places] : m) std::cout << "map: " << key << " x" << places.size() << '\n';

  std::vector<std::unique_ptr<Shape>> shapes;
  shapes.push_back(std::make_unique<Square>(3));
  shapes.push_back(std::make_unique<Rect>(2, 5));
  std::sort(shapes.begin(), shapes.end(), [](const auto &a, const auto &b) { return a->area() > b->area(); });
  for (const auto &shape : shapes)
    std::cout << "shape: " << shape->name() << " area " << shape->area() << ", a square? "
              << (dynamic_cast<const Square *>(shape.get()) ? "yes" : "no") << '\n';

  counter() += 2;
  std::cout << "counter: " << counter() << '\n';

  std::ostringstream line;
  line.width(6);
  line.fill('*');
  line << std::hex << 255 << ' ' << std::dec << 3.25 << ' ' << std::boolalpha << true;
  std::cout << "sstream: " << line.str() << '\n';

  const char *path = "/tmp/libcxx-test.txt";
  {
    std::ofstream out(path);
    for (int i = 1; i <= 3; i++) out << "line " << i << '\n';
    std::cout << "fstream: wrote, good " << out.good() << '\n';
  }
  {
    std::ifstream in(path);
    std::string text;
    int lines = 0, sum = 0, n;
    while (in >> text >> n) { lines++; sum += n; }
    std::cout << "fstream: read " << lines << " lines, sum " << sum << ", eof " << in.eof() << '\n';
  }
  {
    std::fstream both(path, std::ios::in | std::ios::out | std::ios::app);
    both << "line 4\n";
    both.seekg(0, std::ios::end);
    std::cout << "fstream: now " << both.tellg() << " bytes\n";
  }
  std::remove(path);
  std::cout << "fstream: reopen after remove " << std::ifstream(path).is_open() << '\n';

  if (int back = setjmp(jump)) std::cout << "longjmp: back with " << back << '\n';
  else deep(3);

  std::cout << "fork:" << std::endl;   // (flushed, so that the child does not write it again)
  pid_t pid = fork();
  if (pid == 0) {
    std::cout << "  child sees " << shapes.size() << " shapes and " << m["apple"].size() << " apples" << std::endl;
    return 3;
  }
  int status = 0;
  waitpid(pid, &status, 0);
  std::cout << "  parent: the child returned " << WEXITSTATUS(status) << std::endl;
  return 0;
}
