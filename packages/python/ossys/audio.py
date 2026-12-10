"""ossys.audio: sound output (the Audio module, ossys:audio/output).

    from ossys import audio

    audio.tone(440, 200)                       # a beep: frequency in Hz, length in ms
    audio.play(samples, rate=22050)            # bytes of 16-bit samples, or an array
    audio.play_wav("/home/chime.wav")          # a WAV file (PCM, 8 or 16 bit; 24 and 32 bit are cut to 16)

    with audio.Stream(rate=44100, channels=2) as out:   # for sound made as it goes
        while making_sound:
            out.write(block)                   # waits when it is ahead of the speakers
        out.drain()                            # waits until it has been heard

Samples are interleaved: one number for each channel, one frame after another. A stream is
mono or stereo, at a rate of 8000 to 96000 Hz; whatever its rate, the browser plays it at the
right pitch (it resamples, by linear interpolation: simple, not high fidelity). Formats:

    "s16le"   signed 16-bit, little-endian (an array('h'); the default)
    "f32le"   32-bit floating point, -1 to 1 (an array('f'))
    "u8"      unsigned 8-bit

write() takes all it is given, waiting for room, so a program that makes sound faster than it
is played goes at the speed of the sound; try_write() takes what fits now and returns how many
bytes (0 if none). The sound is lost if the user has not yet clicked or pressed a key on the
page (the browser's rule): status()["state"] says "waiting-for-click" then, and nothing waits
for ever. A stream stops when it is closed, and when the program ends or is killed.

    status()           {"state", "sample_rate", "streams", "underruns", "output_latency_us",
                        "volume", "muted", "message"}: state is "unavailable", "ready",
                        "running" or "waiting-for-click"
    volume(), set_volume(v), muted(), set_muted(m)    the master volume (0 to 1) and mute
"""

import array

import ossys

__all__ = ["AudioError", "Stream", "tone", "play", "play_wav", "status", "volume", "set_volume", "muted", "set_muted"]

_service = None
_SIZES = {"u8": 1, "s16le": 2, "f32le": 4}


class AudioError(OSError):
    """An audio call failed: `code` is the interface's error ("unavailable", "invalid", ...)."""

    def __init__(self, code, message=""):
        super().__init__(f"{code}: {message}" if message else code)
        self.code = code


def _audio():
    global _service
    if _service is None:
        try:
            _service = ossys.lookup("ossys:audio/output@0.1")
        except LookupError:
            raise AudioError("unavailable", "the Audio module is not loaded") from None
    return _service


def _call(target, method, *args):
    try:
        return getattr(target, method)(*args)
    except ossys.Error as e:
        message = ""
        if e.code == "unavailable":
            try:
                message = _audio().status()["message"]
            except Exception:  # (only for the explanation)
                pass
        raise AudioError(e.code, message) from None


def status():
    """Whether sound can be made, and what state it is in (see the module's description)."""
    return _audio().status()


def volume():
    """The master volume, 0 to 1."""
    return _audio().master_volume()


def set_volume(level):
    """Sets (and keeps) the master volume, 0 to 1."""
    _call(_audio(), "set_master_volume", float(level))


def muted():
    return _audio().master_muted()


def set_muted(mute=True):
    _call(_audio(), "set_master_muted", bool(mute))


def tone(frequency=880, duration_ms=200, level=0.5):
    """A beep, and no waiting for it to end. It is silent while the page is waiting for a click."""
    _call(_audio(), "tone", float(frequency), int(duration_ms), float(level))


class Stream:
    """An output stream: write samples to it. Usable in a `with` block (closing it stops it)."""

    def __init__(self, rate=44100, channels=2, format="s16le"):
        if format not in _SIZES:
            raise ValueError(f"format must be one of {sorted(_SIZES)}")
        self.rate, self.channels, self.format = rate, channels, format
        self.frame_size = channels * _SIZES[format]
        self._h = _call(_audio(), "open_output", rate, channels, format)

    def write(self, data):
        """Writes all of `data` (bytes, or an array of the stream's format), waiting for room."""
        view = memoryview(data).cast("B")
        done = 0
        while done < len(view):
            done += _call(self._h, "write", bytes(view[done:done + (1 << 18)]), False)
        return done

    def try_write(self, data):
        """Writes what fits now; returns how many bytes were taken (0 if the buffer is full)."""
        try:
            return _call(self._h, "write", bytes(memoryview(data).cast("B")), True)
        except AudioError as e:
            if e.code == "again":
                return 0
            raise

    def writable(self):
        """How many bytes try_write would take now."""
        return self._h.space()

    def wait_writable(self, timeout=None):
        """Waits until some bytes can be written; False if `timeout` seconds pass first."""
        return _call(self._h, "wait_writable", -1 if timeout is None else int(timeout * 1000))

    def drain(self):
        """Waits until everything written has been heard."""
        _call(self._h, "drain")

    def flush(self):
        """Throws away what has been written and not yet played."""
        self._h.flush()

    def pause(self, paused=True):
        self._h.pause(bool(paused))

    def resume(self):
        self._h.pause(False)

    def set_volume(self, level):
        """This stream's own volume, 0 to 1."""
        _call(self._h, "set_volume", float(level))

    def latency(self):
        """{"buffered_frames", "latency_us"}: the delay from a sample written to the speaker, as reported."""
        return self._h.latency()

    def info(self):
        """{"sample_rate", "channels", "format", "buffer_bytes", "frames_played", "underruns", "peak"}."""
        return self._h.info()

    def close(self):
        if self._h is not None:
            self._h.close()
            self._h = None

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


def _format_of(samples, format):
    if format is not None:
        return format
    if isinstance(samples, array.array):
        if samples.typecode == "h":
            return "s16le"
        if samples.typecode == "f":
            return "f32le"
        raise ValueError("an array of samples must be 'h' (16-bit) or 'f' (float)")
    return "s16le"


def play(samples, rate=44100, channels=1, format=None, volume=1.0, wait=True):
    """Plays `samples` (bytes, or an array of 'h' or 'f'): interleaved frames at `rate`.
    Waits until it has been heard unless `wait` is false (the sound then goes on until it ends)."""
    stream = Stream(rate, channels, _format_of(samples, format))
    try:
        if volume != 1.0:
            stream.set_volume(volume)
        stream.write(samples)
        if wait:
            stream.drain()
    finally:
        if wait:
            stream.close()
    return stream if not wait else None


def play_wav(path, volume=1.0):
    """Plays a WAV file (uncompressed PCM, 8 to 32 bits, one or two channels) and waits until it has been heard."""
    import wave

    with wave.open(path, "rb") as w:
        channels, width, rate = w.getnchannels(), w.getsampwidth(), w.getframerate()
        if channels not in (1, 2):
            raise ValueError(f"{path}: {channels} channels (only mono and stereo are played)")
        if width not in (1, 2, 3, 4):
            raise ValueError(f"{path}: {width * 8}-bit samples are not understood")
        with Stream(rate, channels, "u8" if width == 1 else "s16le") as out:
            if volume != 1.0:
                out.set_volume(volume)
            while True:
                chunk = w.readframes(8192)
                if not chunk:
                    break
                if width == 3:
                    # Keep the top two of each three bytes.
                    chunk = b"".join(chunk[i + 1:i + 3] for i in range(0, len(chunk), 3))
                elif width == 4:
                    chunk = b"".join(chunk[i + 2:i + 4] for i in range(0, len(chunk), 4))
                out.write(chunk)
            out.drain()

