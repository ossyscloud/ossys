// The iir1 port's test (toolchains/ports/iir1/build.sh): a fourth-order Butterworth low-pass filter at
// 1 kHz, run over a 100 Hz tone (which it passes) and a 10 kHz tone (which it cuts), and a bad order,
// which the library refuses by throwing. Prints one line; packages/personalities/test/ports.test.ts
// checks it.
#include <Iir.h>
#include <cmath>
#include <cstdio>
#include <stdexcept>

static double level(double hz) {
	Iir::Butterworth::LowPass<4> f;
	f.setup(48000.0, 1000.0);
	double peak = 0;
	for (int i = 0; i < 48000; i++) {
		double y = f.filter(std::sin(2 * M_PI * hz * i / 48000.0));
		if (i > 24000 && std::fabs(y) > peak) peak = std::fabs(y);
	}
	return peak;
}

int main() {
	double low = level(100), high = level(10000);
	bool refused = false;
	try {
		Iir::Butterworth::LowPass<2> f;
		f.setup(5, 48000.0, 1000.0);  // an order above the filter's most
	} catch (const std::invalid_argument &) {
		refused = true;
	}
	std::printf("iir1: pass %.2f cut %.4f %s\n", low, high, refused ? "refused" : "accepted");
	return low > 0.9 && high < 0.01 && refused ? 0 : 1;
}
