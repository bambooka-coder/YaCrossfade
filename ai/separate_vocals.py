import json
import os
import subprocess
import sys
import numpy as np
import onnxruntime as ort
import imageio_ffmpeg

N_FFT = 6144
HOP = 1024
DIM_F = 3072
DIM_T = 256
SR = 44100
CHUNK_SIZE = HOP * (DIM_T - 1)  # 261120 samples (~5.92 s)
COMPENSATION = 1.035

WINDOW = np.hanning(N_FFT + 1)[:-1].astype(np.float32)
WIN_SQ = WINDOW * WINDOW


def emit(pct, stage, **extra):
    payload = {"pct": int(pct), "stage": stage, **extra}
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def decode_audio(ffmpeg_exe, input_path):
    cmd = [
        ffmpeg_exe,
        "-v", "error",
        "-i", input_path,
        "-f", "f32le",
        "-ac", "2",
        "-ar", str(SR),
        "pipe:1",
    ]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"ffmpeg decode failed: {err or proc.returncode}")
    pcm = np.frombuffer(proc.stdout, dtype=np.float32)
    if pcm.size == 0:
        raise RuntimeError("Decoded audio is empty")
    n_samples = (pcm.size // 2)
    stereo = pcm[: n_samples * 2].reshape(n_samples, 2).T.copy()  # (2, N)
    return stereo


def encode_mp3(ffmpeg_exe, stereo, output_path):
    pcm = np.clip(stereo * COMPENSATION, -1.0, 1.0).T.astype(np.float32)  # (N, 2)
    cmd = [
        ffmpeg_exe,
        "-v", "error",
        "-y",
        "-f", "f32le",
        "-ac", "2",
        "-ar", str(SR),
        "-i", "pipe:0",
        "-c:a", "libmp3lame",
        "-b:a", "256k",
        output_path,
    ]
    proc = subprocess.run(cmd, input=pcm.tobytes(), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"ffmpeg encode failed: {err or proc.returncode}")


def stft_chunk(chunk_2d):
    """chunk_2d: (2, CHUNK_SIZE) -> (1, 4, DIM_F, DIM_T) float32"""
    pad = N_FFT // 2
    padded = np.pad(chunk_2d, ((0, 0), (pad, pad)), mode="reflect")
    # Build strided frames: (2, DIM_T, N_FFT)
    s0, s1 = padded.strides
    frames = np.lib.stride_tricks.as_strided(
        padded,
        shape=(2, DIM_T, N_FFT),
        strides=(s0, HOP * s1, s1),
    )
    spec = np.fft.rfft(frames * WINDOW[None, None, :], axis=-1)  # (2, DIM_T, 3073)
    spec = spec[:, :, :DIM_F].transpose(0, 2, 1)  # (2, 3072, 256)
    out = np.empty((1, 4, DIM_F, DIM_T), dtype=np.float32)
    out[0, 0] = spec[0].real
    out[0, 1] = spec[0].imag
    out[0, 2] = spec[1].real
    out[0, 3] = spec[1].imag
    return out


def istft_chunk(spec_4d):
    """spec_4d: (1, 4, DIM_F, DIM_T) -> (2, CHUNK_SIZE) float32"""
    l_cplx = spec_4d[0, 0] + 1j * spec_4d[0, 1]  # (3072, 256)
    r_cplx = spec_4d[0, 2] + 1j * spec_4d[0, 3]
    n_bins = N_FFT // 2 + 1
    full_l = np.zeros((DIM_T, n_bins), dtype=np.complex64)
    full_r = np.zeros((DIM_T, n_bins), dtype=np.complex64)
    full_l[:, :DIM_F] = l_cplx.T
    full_r[:, :DIM_F] = r_cplx.T

    frames_l = np.fft.irfft(full_l, n=N_FFT, axis=-1).astype(np.float32) * WINDOW[None, :]
    frames_r = np.fft.irfft(full_r, n=N_FFT, axis=-1).astype(np.float32) * WINDOW[None, :]

    pad = N_FFT // 2
    total_len = CHUNK_SIZE + 2 * pad
    out = np.zeros((2, total_len), dtype=np.float32)
    norm = np.zeros(total_len, dtype=np.float32)

    for t in range(DIM_T):
        start = t * HOP
        end = start + N_FFT
        out[0, start:end] += frames_l[t]
        out[1, start:end] += frames_r[t]
        norm[start:end] += WIN_SQ

    valid = norm > 1e-8
    out[:, valid] /= norm[valid]
    return out[:, pad : pad + CHUNK_SIZE]


def separate(input_path, output_path, model_path):
    ffmpeg_exe = imageio_ffmpeg.get_ffmpeg_exe()
    emit(5, "decode")
    audio = decode_audio(ffmpeg_exe, input_path)
    orig_len = audio.shape[1]

    emit(12, "load_model")
    opts = ort.SessionOptions()
    cpu_cnt = os.cpu_count() or 8
    opts.intra_op_num_threads = max(2, min(12, cpu_cnt - 2))
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    session = ort.InferenceSession(model_path, sess_options=opts, providers=["CPUExecutionProvider"])
    input_name = session.get_inputs()[0].name
    output_name = session.get_outputs()[0].name

    # Smooth 50% overlap-add window for click-free chunk blending
    step = CHUNK_SIZE // 2
    blend_win = np.hanning(CHUNK_SIZE).astype(np.float32)
    # Keep ends finite so first/last samples are properly normalized
    blend_win = np.maximum(blend_win, 1e-3)

    if orig_len < CHUNK_SIZE:
        pad_right = CHUNK_SIZE - orig_len
        padded_audio = np.pad(audio, ((0, 0), (0, pad_right)), mode="constant")
        starts = [0]
    else:
        rem = (orig_len - CHUNK_SIZE) % step
        pad_right = (step - rem) % step
        padded_audio = np.pad(audio, ((0, 0), (0, pad_right)), mode="constant")
        starts = list(range(0, padded_audio.shape[1] - CHUNK_SIZE + 1, step))

    out_acc = np.zeros_like(padded_audio, dtype=np.float32)
    win_acc = np.zeros(padded_audio.shape[1], dtype=np.float32)

    total_chunks = max(1, len(starts))
    for idx, start in enumerate(starts):
        chunk = padded_audio[:, start : start + CHUNK_SIZE]
        inp = stft_chunk(chunk)
        pred = session.run([output_name], {input_name: inp})[0]
        wav = istft_chunk(pred)
        w = blend_win if total_chunks > 1 else np.ones(CHUNK_SIZE, dtype=np.float32)
        out_acc[:, start : start + CHUNK_SIZE] += wav * w[None, :]
        win_acc[start : start + CHUNK_SIZE] += w
        pct = 15 + int(((idx + 1) / total_chunks) * 77)
        emit(pct, "inference", chunk=idx + 1, total=total_chunks)

    valid = win_acc > 1e-8
    out_acc[:, valid] /= win_acc[valid]
    result = out_acc[:, :orig_len]

    # Guard against NaN/Inf
    if not np.isfinite(result).all():
        raise RuntimeError("Model output contained non-finite values")

    emit(95, "encode")
    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
    encode_mp3(ffmpeg_exe, result, output_path)
    emit(100, "done")


def main():
    if len(sys.argv) < 4:
        print(json.dumps({"error": "Usage: separate_vocals.py <input> <output_mp3> <model_onnx>"}), flush=True)
        sys.exit(2)
    try:
        separate(sys.argv[1], sys.argv[2], sys.argv[3])
    except Exception as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False), flush=True)
        sys.exit(1)


if __name__ == "__main__":
    main()
