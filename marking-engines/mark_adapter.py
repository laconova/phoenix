"""Phoenix mark adapter (Art. 50 M2): one job per process, like voice-engines/chatterbox_adapter.py.

    python mark_adapter.py <spec.json>

spec = {op, kind, in, out, ffmpeg, device, payload}
  op      embed | detect | warmup
  kind    image | video | audio
  payload {image: "<61 chars 0/1>", video: "<32 chars 0/1>", audio: "<16 chars 0/1>"}

The last stdout line is always `RESULT <one-line json>`. The JS side trusts that line and the out file.
Engines: TrustMark 0.9.2 (image, model P, BCH_5), VideoSeal 1.0 (video, scaling_w 0.5), AudioSeal 0.2.1 (audio, 16 bit).
The caller sets cwd = the VideoSeal source tree and TORCH_HOME / HF_HOME / XDG_CACHE_HOME into the engine root.
"""
import json
import math
import os

# AudioSeal wraps its generator in torch.compile unless this is set; a user machine has no C++ compiler (Windows: no cl).
# It is read at import time, so it must be set before anything imports audioseal.
os.environ.setdefault("NO_TORCH_COMPILE", "1")
import re
import shutil
import subprocess
import sys
import tempfile
import time

IMAGE_BITS, VIDEO_BITS, AUDIO_BITS = 61, 32, 16
VIDEO_REPEAT = 8
VIDEO_PRESENT_ACC = 0.65
AUDIO_PRESENT_PROB = 0.3
SPEC_CHUNK = 30
# S15: the AudioSeal delta is scaled by a smoothed envelope of the signal, so pauses / near-silence stay clean (no audible hiss)
AUDIO_WM_ALPHA = 1.0         # strength of the delta where the signal is audible
AUDIO_ENV_THR_DB = -55.0     # UPPER bound of the full-mark threshold (smoothed power level, dBFS)
AUDIO_ENV_REL_DB = 25.0      # the threshold sits this many dB below the file's own 95th-percentile level (r2: quiet material still gets marked)
AUDIO_ENV_THR_MIN_DB = -80.0 # LOWER bound: digital silence must not get the full mark (+125 dB floor)
AUDIO_ENV_KNEE_DB = 12.0     # the mark fades out linearly over this many dB below the threshold (none at THR - KNEE)
AUDIO_ENV_SMOOTH_MS = 20.0   # moving-average width for the power estimate and for the gain curve (no clicks)
AUDIO_SILENT_DB = -70.0      # r3: a track whose loudest 20 ms smoothed level on any channel is at or below this is silent (nothing audible to mark)


class MarkError(Exception):
    def __init__(self, code, message):
        Exception.__init__(self, message)
        self.code = code


# ── offline guard ────────────────────────────────────────────────────────────────────────────────────
# spec.noNetwork === true: marking never touches the network after install. Every attempt is counted and refused; the
# result JSON carries netAttempts (an install-time "offline proof" must see 0).
_NET = {"attempts": 0, "on": False}


def _install_socket_guard():
    import socket

    def _host(args):
        try:
            a = args[0]
            if isinstance(a, tuple) and a:
                return str(a[0])
            return str(a)
        except Exception:  # noqa: BLE001
            return "?"

    def _refuse(*args, **kwargs):
        _NET["attempts"] += 1
        raise MarkError("MARK_NETWORK", "network access attempted (" + _host(args) + ") - the mark engine runs offline")

    def _refuse_method(self, *args, **kwargs):
        return _refuse(*args, **kwargs)

    socket.socket.connect = _refuse_method
    socket.socket.connect_ex = _refuse_method
    socket.create_connection = _refuse
    socket.getaddrinfo = _refuse
    _NET["on"] = True


def _result(obj):
    sys.stdout.write("\nRESULT " + json.dumps(obj, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def _bits(payload, kind, n):
    s = (payload or {}).get(kind)
    if not isinstance(s, str) or len(s) != n or any(c not in "01" for c in s):
        raise MarkError("MARK_BAD_SPEC", "payload." + kind + " must be " + str(n) + " chars of 0/1")
    return s


def _device(want):
    import torch
    if want == "cpu":
        return "cpu"
    if want == "cuda":
        if not torch.cuda.is_available():
            raise MarkError("MARK_DEVICE", "cuda requested but not available")
        return "cuda"
    return "cuda" if torch.cuda.is_available() else "cpu"


# ── loaders ──────────────────────────────────────────────────────────────────────────────────────────
def _load_trustmark(dev):
    from trustmark import TrustMark
    return TrustMark(verbose=False, model_type="P", device=dev, use_ECC=True,
                     encoding_type=TrustMark.Encoding.BCH_5, loadRemover=False)


def _load_videoseal(dev):
    cwd = os.getcwd()
    if cwd not in sys.path:
        sys.path.append(cwd)
    import videoseal
    model = videoseal.load("videoseal").to(dev).eval()
    model.blender.scaling_w = 0.5
    return model


def _load_audioseal(dev):
    from audioseal import AudioSeal
    gen = AudioSeal.load_generator("audioseal_wm_16bits").to(dev).eval()
    det = AudioSeal.load_detector("audioseal_detector_16bits").to(dev).eval()
    return gen, det


# ── audio helpers ────────────────────────────────────────────────────────────────────────────────────
def _resample(x, a, b):
    import numpy as np
    import scipy.signal as ss
    if a == b:
        return x.astype(np.float32)
    g = math.gcd(a, b)
    return ss.resample_poly(x, b // g, a // g).astype(np.float32)


def _moving_average(v, w):
    """Centred moving average of width w samples in O(n) (cumulative sum; files can be minutes long)."""
    import numpy as np
    n = len(v)
    if w <= 1 or n == 0:
        return v.astype(np.float64)
    cs = np.concatenate(([0.0], np.cumsum(v, dtype=np.float64)))
    idx = np.arange(n)
    lo = np.maximum(idx - w // 2, 0)
    hi = np.minimum(lo + w, n)
    lo = np.maximum(hi - w, 0)
    return (cs[hi] - cs[lo]) / (hi - lo)


def _audio_silent(x, sr):
    """True when the track is silent: the loudest 20 ms smoothed level on any channel is <= AUDIO_SILENT_DB (digital silence / nothing audible)."""
    import numpy as np
    if x.ndim < 2 or x.shape[0] == 0 or x.shape[1] == 0:
        return True
    w = max(1, int(round(sr * AUDIO_ENV_SMOOTH_MS / 1000.0)))
    loudest = -1e9
    for c in range(x.shape[1]):
        p = _moving_average(x[:, c].astype(np.float64) ** 2, w)
        lev = 10.0 * np.log10(np.maximum(p, 1e-20))
        loudest = max(loudest, float(lev.max()))
    return bool(loudest <= AUDIO_SILENT_DB)


def _audio_env_gain(mono, sr):
    """Per-sample gain in [0, 1] (float32): 1 where the smoothed power is >= the level-relative threshold (95th percentile - AUDIO_ENV_REL_DB, bounded by AUDIO_ENV_THR_MIN_DB..AUDIO_ENV_THR_DB), 0 at <= THR - KNEE, linear in dB between."""
    import numpy as np
    w = max(1, int(round(sr * AUDIO_ENV_SMOOTH_MS / 1000.0)))
    p = _moving_average(mono.astype(np.float64) ** 2, w)
    lev = 10.0 * np.log10(np.maximum(p, 1e-20))
    thr = max(AUDIO_ENV_THR_MIN_DB, min(AUDIO_ENV_THR_DB, float(np.percentile(lev, 95)) - AUDIO_ENV_REL_DB))
    g = np.clip((lev - (thr - AUDIO_ENV_KNEE_DB)) / AUDIO_ENV_KNEE_DB, 0.0, 1.0)
    g = np.clip(_moving_average(g, w), 0.0, 1.0)
    return g.astype(np.float32)


def _audio_embed_array(x, sr, bits, gen, dev):
    """x: float32 [n, ch]. Returns float32 [n, ch] with the AudioSeal delta added to every channel,
    scaled by a smoothed signal envelope: full strength on audible parts, none in pauses / silence, so the mark is not heard as hiss (S15)."""
    import numpy as np
    import torch
    mono = x.mean(axis=1).astype(np.float32)
    t = torch.from_numpy(_resample(mono, sr, 16000))[None, None].to(dev)
    msg = torch.tensor([[int(c) for c in bits]], dtype=torch.int32).to(dev)
    with torch.no_grad():
        d = gen.get_watermark(t, 16000, message=msg)
    d = _resample(d[0, 0].cpu().numpy(), 16000, sr)
    n = min(len(d), len(mono))
    g = _audio_env_gain(mono, sr)
    n = min(n, len(g))
    y = x.copy()
    y[:n, :] += (AUDIO_WM_ALPHA * g[:n] * d[:n])[:, None]
    return y


def _audio_detect_array(x, sr, bits, det, dev):
    import numpy as np
    import torch
    mono = x.mean(axis=1).astype(np.float32)
    t = torch.from_numpy(_resample(mono, sr, 16000))[None, None].to(dev)
    with torch.no_grad():
        p, m = det.detect_watermark(t, 16000)
    sent = [int(c) for c in bits]
    got = [int(v) for v in m[0].cpu().tolist()]
    exact = got == sent
    acc = sum(1 for a, b in zip(got, sent) if a == b) / float(len(sent))
    prob = float(p)
    return {"prob": round(prob, 4), "bitAcc": round(acc, 4), "bitsExact": bool(exact),
            "present": bool(exact and prob >= AUDIO_PRESENT_PROB)}


# ── ffmpeg helpers ───────────────────────────────────────────────────────────────────────────────────
def _has_audio(ffmpeg, path):
    r = subprocess.run([ffmpeg, "-hide_banner", "-i", path], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                       stdin=subprocess.DEVNULL)
    return re.search(r"Stream #\S+.*Audio:", r.stderr.decode("utf-8", "replace")) is not None


def _extract_audio(ffmpeg, path, out_wav):
    # R5-1: keep the stream start - sample 0 of the WAV = time 0 of the file (a late-starting sound is not moved to 0 s)
    r = subprocess.run([ffmpeg, "-y", "-loglevel", "error", "-i", path, "-vn", "-af", "aresample=async=1:first_pts=0", "-c:a", "pcm_f32le", out_wav],
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL)
    if r.returncode != 0 or not os.path.exists(out_wav):
        raise MarkError("MARK_AUDIO_FAILED", "could not extract the audio stream: " + r.stderr.decode("utf-8", "replace")[-200:])


# ── image ────────────────────────────────────────────────────────────────────────────────────────────
def image_embed(spec, tmp):
    from PIL import Image
    dev = _device(spec.get("device"))
    bits = _bits(spec.get("payload"), "image", IMAGE_BITS)
    tm = _load_trustmark(dev)
    im = Image.open(spec["in"])
    im.load()
    alpha = None
    if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
        alpha = im.convert("RGBA").getchannel("A")
    rgb = im.convert("RGB")
    out = tm.encode(rgb, bits, MODE="binary").convert("RGB")
    if out.size != rgb.size:
        raise MarkError("MARK_EMBED_FAILED", "unexpected output size")
    if alpha is not None:
        out.putalpha(alpha)
    out.save(spec["out"], "PNG")
    return {"engine": "trustmark", "audio": None, "device": dev}


def image_detect(spec, tmp):
    from PIL import Image
    dev = _device(spec.get("device"))
    bits = _bits(spec.get("payload"), "image", IMAGE_BITS)
    tm = _load_trustmark(dev)
    im = Image.open(spec["in"])
    im.load()
    secret, present, _version = tm.decode(im.convert("RGB"), MODE="binary")
    secret = str(secret)
    return {"engine": "trustmark", "present": bool(present), "payloadExact": bool(present and secret == bits),
            "bits": secret, "device": dev}


# ── audio ────────────────────────────────────────────────────────────────────────────────────────────
def audio_embed(spec, tmp):
    import soundfile as sf
    dev = _device(spec.get("device"))
    bits = _bits(spec.get("payload"), "audio", AUDIO_BITS)
    gen, det = _load_audioseal(dev)
    info = sf.info(spec["in"])
    x, sr = sf.read(spec["in"], dtype="float32", always_2d=True)
    y = _audio_embed_array(x, sr, bits, gen, dev)
    sf.write(spec["out"], y, sr, subtype=info.subtype, format="WAV")
    # r2: read the written file back — a file too quiet / silent to carry the mark is reported, not claimed
    yb, srb = sf.read(spec["out"], dtype="float32", always_2d=True)
    rb = _audio_detect_array(yb, srb, bits, det, dev)
    readback = {"prob": rb["prob"], "bitAcc": rb["bitAcc"]}
    if rb.get("present") is not True:
        return {"engine": "none", "audio": None, "weak": True, "silent": _audio_silent(x, sr), "readback": readback, "device": dev}
    return {"engine": "audioseal", "audio": "audioseal", "readback": readback, "device": dev}


def audio_detect(spec, tmp):
    import soundfile as sf
    dev = _device(spec.get("device"))
    bits = _bits(spec.get("payload"), "audio", AUDIO_BITS)
    _gen, det = _load_audioseal(dev)
    x, sr = sf.read(spec["in"], dtype="float32", always_2d=True)
    r = _audio_detect_array(x, sr, bits, det, dev)
    r["engine"] = "audioseal"
    r["device"] = dev
    return r


# ── video ────────────────────────────────────────────────────────────────────────────────────────────
def _frames(path):
    import cv2
    cap = cv2.VideoCapture(path)
    if not cap.isOpened():
        raise MarkError("MARK_VIDEO_FAILED", "could not open the video")
    fps = cap.get(cv2.CAP_PROP_FPS) or 0.0
    w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))

    def gen():
        import numpy as np
        try:
            while True:
                chunk = []
                while len(chunk) < SPEC_CHUNK:
                    ok, f = cap.read()
                    if not ok:
                        break
                    chunk.append(f[:, :, ::-1])
                if not chunk:
                    return
                yield np.stack(chunk)
                if len(chunk) < SPEC_CHUNK:
                    return
        finally:
            cap.release()
    return gen(), (fps if fps and fps > 0 else 24.0), w, h


def _count_frames(ffmpeg, path):
    """Number of video frames in the file (stream copy to null; the last frame= of ffmpeg's progress), None when unreadable."""
    r = subprocess.run([ffmpeg, "-hide_banner", "-nostdin", "-i", path, "-map", "0:v:0", "-c", "copy", "-f", "null", "-"],
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    m = re.findall(r"frame=\s*(\d+)", r.stderr.decode("utf-8", "replace"))
    return int(m[-1]) if m else None


def _to_tensor(a, dev):
    import torch
    return (torch.from_numpy(a.copy()).permute(0, 3, 1, 2).float() / 255.0).to(dev)


def video_embed(spec, tmp):
    import numpy as np
    import soundfile as sf
    import torch
    dev = _device(spec.get("device"))
    ff = spec["ffmpeg"]
    vbits = _bits(spec.get("payload"), "video", VIDEO_BITS)
    abits = _bits(spec.get("payload"), "audio", AUDIO_BITS)
    has_audio = _has_audio(ff, spec["in"])
    audio_engine = None
    audio_weak = False
    audio_silent = False
    model = _load_videoseal(dev)
    msg = torch.tensor([int(c) for c in vbits * VIDEO_REPEAT], dtype=torch.float32)[None].to(dev)
    frames, fps, w, h = _frames(spec["in"])
    v_only = os.path.join(tmp, "v_only.mp4") if has_audio else spec["out"]
    cmd = [ff, "-loglevel", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "%dx%d" % (w, h),
           "-r", repr(fps), "-i", "-"]
    padded = (w % 2 == 1) or (h % 2 == 1)   # yuv420p H.264 cannot carry odd sizes: pad one pixel row/column
    cmd += ["-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", "-c:v", "libx264", "-crf", "18", "-pix_fmt", "yuv420p",
            "-movflags", "+faststart", "-f", "mp4", v_only]
    errf = open(os.path.join(tmp, "ffmpeg.err"), "wb")
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=errf)
    n = 0
    pipe_broken = False
    try:
        with torch.no_grad():
            for chunk in frames:
                c = _to_tensor(chunk, dev)
                o = model.embed(c, msgs=msg.repeat(len(c), 1), is_video=False)["imgs_w"].clamp(0, 1)
                arr = (o * 255).round().byte().permute(0, 2, 3, 1).cpu().numpy()
                try:
                    proc.stdin.write(np.ascontiguousarray(arr).tobytes())
                except (BrokenPipeError, OSError):
                    pipe_broken = True
                    break
                n += len(arr)
        if not pipe_broken:
            try:
                proc.stdin.close()
            except (BrokenPipeError, OSError):
                pipe_broken = True
        if pipe_broken:
            try:
                proc.kill()
            except Exception:
                pass
        rc = proc.wait()
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass
        raise
    finally:
        errf.close()
    del model
    if pipe_broken:
        err = ""
        try:
            err = open(os.path.join(tmp, "ffmpeg.err"), "rb").read().decode("utf-8", "replace")[-300:]
        except Exception:
            pass
        raise MarkError("MARK_VIDEO_FAILED", "ffmpeg stopped reading the frames (frames=%d): %s" % (n, err))
    if rc != 0 or n == 0 or not os.path.exists(v_only):
        err = ""
        try:
            err = open(os.path.join(tmp, "ffmpeg.err"), "rb").read().decode("utf-8", "replace")[-300:]
        except Exception:
            pass
        raise MarkError("MARK_VIDEO_FAILED", "ffmpeg write failed (frames=%d): %s" % (n, err))
    if has_audio:
        a_in = os.path.join(tmp, "a_in.wav")
        _extract_audio(ff, spec["in"], a_in)
        gen, _det = _load_audioseal(dev)
        x, sr = sf.read(a_in, dtype="float32", always_2d=True)
        # r4: fit the track to the picture (longer -> cut, shorter -> padded with silence); the mux never trims to the shorter stream
        target = int(round(n * sr / fps))
        if len(x) > target:
            x = x[:target]
        elif len(x) < target:
            x = np.concatenate([x, np.zeros((target - len(x), x.shape[1]), np.float32)], axis=0)
        y = _audio_embed_array(x, sr, abits, gen, dev)
        rb = _audio_detect_array(y, sr, abits, _det, dev)   # r2: read-back
        if rb.get("present") is True:
            wm_wav = os.path.join(tmp, "a_wm.wav")
            sf.write(wm_wav, y, sr, subtype="FLOAT", format="WAV")
            audio_engine = "audioseal"
        else:
            wm_wav = os.path.join(tmp, "a_fit.wav")   # too quiet / silent to carry the mark: keep the (fitted) original track
            sf.write(wm_wav, x, sr, subtype="FLOAT", format="WAV")
            audio_engine = None
            audio_weak = True
            audio_silent = _audio_silent(x, sr)
        del x, y, gen, _det
        mux = [ff, "-loglevel", "error", "-y", "-i", v_only, "-i", wm_wav, "-map", "0:v:0", "-map", "1:a:0",
               "-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-frames:v", str(n), "-movflags", "+faststart",
               "-f", "mp4", spec["out"]]
        mr = subprocess.run(mux, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        if mr.returncode != 0 or not os.path.exists(spec["out"]):
            raise MarkError("MARK_VIDEO_FAILED", "ffmpeg mux failed: " + mr.stderr.decode("utf-8", "replace")[-300:])
    out_frames = _count_frames(ff, spec["out"])
    if out_frames != n:
        raise MarkError("MARK_VIDEO_FAILED", "frame count changed (%d frames read, %s written)" % (n, out_frames))
    res = {"engine": "videoseal", "audio": audio_engine, "device": dev, "frames": n, "padded": padded}
    if audio_weak:
        res["audioWeak"] = True
        res["audioSilent"] = bool(audio_silent)
    return res


def video_detect(spec, tmp):
    import numpy as np
    import soundfile as sf
    import torch
    dev = _device(spec.get("device"))
    ff = spec["ffmpeg"]
    vbits = _bits(spec.get("payload"), "video", VIDEO_BITS)
    abits = _bits(spec.get("payload"), "audio", AUDIO_BITS)
    model = _load_videoseal(dev)
    frames, _fps, _w, _h = _frames(spec["in"])
    total = None
    n = 0
    with torch.no_grad():
        for chunk in frames:
            p = model.detect(_to_tensor(chunk, dev), is_video=True)["preds"].float().cpu()[:, 1:]
            s = p.sum(0)
            total = s if total is None else total + s
            n += len(p)
    if n == 0:
        raise MarkError("MARK_VIDEO_FAILED", "no frames could be decoded")
    mean = (total / n).numpy()
    sent = np.array([int(c) for c in vbits * VIDEO_REPEAT])
    acc = float(np.mean((mean > 0).astype(int) == sent))
    rec = (mean.reshape(VIDEO_REPEAT, VIDEO_BITS).sum(0) > 0).astype(int)
    exact = "".join(str(int(v)) for v in rec) == vbits
    res = {"engine": "videoseal", "present": bool(acc >= VIDEO_PRESENT_ACC), "payloadExact": bool(exact),
           "bitAcc": round(acc, 4), "frames": n, "device": dev}
    if _has_audio(ff, spec["in"]):
        a_in = os.path.join(tmp, "a_in.wav")
        _extract_audio(ff, spec["in"], a_in)
        _gen, det = _load_audioseal(dev)
        x, sr = sf.read(a_in, dtype="float32", always_2d=True)
        res["audio"] = _audio_detect_array(x, sr, abits, det, dev)
        res["audio"]["silent"] = _audio_silent(x, sr)
    return res


OPS = {
    ("embed", "image"): image_embed, ("embed", "video"): video_embed, ("embed", "audio"): audio_embed,
    ("detect", "image"): image_detect, ("detect", "video"): video_detect, ("detect", "audio"): audio_detect,
}


def _files_in(d, recursive=False):
    out = []
    if not os.path.isdir(d):
        return out
    if recursive:
        for base, _dirs, names in os.walk(d):
            for n in sorted(names):
                out.append(os.path.join(base, n))
    else:
        for n in sorted(os.listdir(d)):
            p = os.path.join(d, n)
            if os.path.isfile(p):
                out.append(p)
    return out


def _weight_files():
    """Absolute paths of the weight files that exist after loading (the installer records them in its marker)."""
    import trustmark
    image = [p for p in _files_in(os.path.join(os.path.dirname(os.path.abspath(trustmark.__file__)), "models"))
             if os.path.basename(p) != "README.md"]
    video = _files_in(os.path.join(os.getcwd(), "ckpts"))
    xdg = os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache")
    audio = _files_in(os.path.join(xdg, "audioseal"), recursive=True)
    return {"image": image, "video": video, "audio": audio}


def warmup(spec):
    dev = _device(spec.get("device"))
    _load_trustmark(dev)
    _load_audioseal(dev)
    _load_videoseal(dev)
    return {"device": dev, "models": ["trustmark-P", "videoseal-1.0", "audioseal-16bits"], "files": _weight_files()}


def main():
    t0 = time.time()
    tmp = None
    own_tmp = False
    try:
        if len(sys.argv) != 2:
            raise MarkError("MARK_BAD_SPEC", "usage: mark_adapter.py <spec.json>")
        with open(sys.argv[1], "r", encoding="utf-8") as fh:
            spec = json.load(fh)
        if spec.get("noNetwork") is True:
            _install_socket_guard()   # BEFORE any engine import
        op, kind = spec.get("op"), spec.get("kind")
        if op == "warmup":
            res = warmup(spec)
        else:
            if (op, kind) not in OPS:
                raise MarkError("MARK_BAD_SPEC", "unknown op/kind")
            for k in ("in",) + (("out",) if op == "embed" else ()):
                if not isinstance(spec.get(k), str) or not os.path.isabs(spec[k]):
                    raise MarkError("MARK_BAD_SPEC", k + " must be an absolute path")
            if not os.path.isfile(spec["in"]):
                raise MarkError("MARK_BAD_SPEC", "input file not found")
            spec.setdefault("ffmpeg", "ffmpeg")
            if isinstance(spec.get("tmp"), str) and os.path.isdir(spec["tmp"]):
                tmp = spec["tmp"]   # owned (and removed) by the caller
            else:
                tmp = tempfile.mkdtemp(prefix="phoenix-mark-job-")
                own_tmp = True
            import torch
            torch.set_grad_enabled(False)
            res = OPS[(op, kind)](spec, tmp)
            if op == "embed" and (not os.path.exists(spec["out"]) or os.path.getsize(spec["out"]) == 0):
                raise MarkError("MARK_EMBED_FAILED", "no output produced")
        out = {"ok": True}
        out.update(res)
        if _NET["on"]:
            out["netAttempts"] = _NET["attempts"]
        out["seconds"] = round(time.time() - t0, 2)
        _result(out)
        return 0
    except MarkError as e:
        r = {"ok": False, "code": e.code, "message": str(e)[:300]}
        if _NET["on"]:
            r["netAttempts"] = _NET["attempts"]
        _result(r)
        return 1
    except Exception as e:  # noqa: BLE001 - every failure becomes an honest RESULT line
        r = {"ok": False, "code": "MARK_ADAPTER_ERROR", "message": (type(e).__name__ + ": " + str(e))[:300]}
        if _NET["on"]:
            r["netAttempts"] = _NET["attempts"]
        _result(r)
        return 1
    finally:
        if tmp and own_tmp:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
