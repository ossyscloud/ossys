// The test of the ICU port: built by toolchains/ports/icu/build.sh into .cache/programs/icu and run
// inside OSSys by run.ts. Each check uses a different part of ICU and of its filtered data; the last
// line is "PASS" when all held.
#include <unicode/brkiter.h>
#include <unicode/coll.h>
#include <unicode/normalizer2.h>
#include <unicode/ubidi.h>
#include <unicode/uchar.h>
#include <unicode/uclean.h>
#include <unicode/unistr.h>
#include <unicode/uversion.h>
#include <cstdio>
#include <memory>
#include <string>
#include <thread>

static int failed = 0;
static void check(bool ok, const char *what, const std::string &got) {
  std::printf("%s %s: %s\n", ok ? "ok" : "FAIL", what, got.c_str());
  if (!ok) failed++;
}
static std::string utf8(const icu::UnicodeString &s) {
  std::string out;
  return s.toUTF8String(out);
}

int main() {
  UErrorCode e = U_ZERO_ERROR;
  UVersionInfo v;
  char version[U_MAX_VERSION_STRING_LENGTH];
  u_getVersion(v);
  u_versionToString(v, version);
  u_init(&e);
  check(U_SUCCESS(e) && std::string(version).rfind("79.", 0) == 0, "data and version", version + std::string(" ") + u_errorName(e));

  // Properties and case mapping (compiled into libicuuc), with a locale's special casing.
  icu::UnicodeString s = icu::UnicodeString::fromUTF8("straße istanbul");
  check(utf8(icu::UnicodeString(s).toUpper("de")) == "STRASSE ISTANBUL", "upper case (de)", utf8(icu::UnicodeString(s).toUpper("de")));
  check(utf8(icu::UnicodeString(s).toUpper("tr")) == "STRASSE İSTANBUL", "upper case (tr)", utf8(icu::UnicodeString(s).toUpper("tr")));
  check(u_isalpha(0x00E9) && u_isdigit(0x0663) && u_charDirection(0x05D0) == U_RIGHT_TO_LEFT, "properties", "é, ٣, א");

  // Normalisation (nfc.nrm).
  e = U_ZERO_ERROR;
  const icu::Normalizer2 *nfc = icu::Normalizer2::getNFCInstance(e);
  icu::UnicodeString composed = U_SUCCESS(e) ? nfc->normalize(icu::UnicodeString::fromUTF8("e\xCC\x81"), e) : icu::UnicodeString();
  check(U_SUCCESS(e) && composed.length() == 1 && composed.charAt(0) == 0xE9, "NFC", u_errorName(e));

  // No collation (left out of the data by filter.json): a collator cannot be made.
  e = U_ZERO_ERROR;
  std::unique_ptr<icu::Collator> sv(icu::Collator::createInstance(icu::Locale("sv"), e));
  check(U_FAILURE(e), "no collation data", u_errorName(e));

  // Word breaking by rules.
  e = U_ZERO_ERROR;
  std::unique_ptr<icu::BreakIterator> words(icu::BreakIterator::createWordInstance(icu::Locale("en"), e));
  int n = 0;
  if (U_SUCCESS(e)) {
    words->setText(icu::UnicodeString("The quick, brown fox."));
    for (int32_t p = words->first(); p != icu::BreakIterator::DONE; p = words->next())
      if (words->getRuleStatus() >= UBRK_WORD_LETTER) n++;
  }
  check(n == 4, "word breaks", std::to_string(n) + " words, " + u_errorName(e));

  // Bidirectional text.
  e = U_ZERO_ERROR;
  icu::UnicodeString mixed = icu::UnicodeString::fromUTF8("abc \xD7\xA9\xD7\x9C\xD7\x95\xD7\x9D");
  UBiDi *bidi = ubidi_open();
  ubidi_setPara(bidi, mixed.getBuffer(), mixed.length(), UBIDI_DEFAULT_LTR, nullptr, &e);
  check(U_SUCCESS(e) && ubidi_getLevelAt(bidi, 0) == 0 && ubidi_getLevelAt(bidi, 5) == 1, "bidi", u_errorName(e));
  ubidi_close(bidi);

  // From another thread (the threaded flavour): a break iterator made there.
  bool fromThread = false;
  std::thread([&] {
    UErrorCode te = U_ZERO_ERROR;
    std::unique_ptr<icu::BreakIterator> chars(icu::BreakIterator::createCharacterInstance(icu::Locale("fr"), te));
    if (U_SUCCESS(te)) {
      chars->setText(icu::UnicodeString::fromUTF8("e\xCC\x81t\xC3\xA9"));
      int n = 0;
      for (int32_t p = chars->next(); p != icu::BreakIterator::DONE; p = chars->next()) n++;
      fromThread = n == 3;
    }
  }).join();
  check(fromThread, "a thread", fromThread ? "3 characters" : "failed");

  u_cleanup();
  std::printf("%s\n", failed ? "FAIL" : "PASS");
  return failed ? 1 : 0;
}
