import asyncio
from concurrent.futures import ThreadPoolExecutor
import ctypes
import gc
import hmac
import io
import logging
import os
import re
import signal
import sys
import threading
import time
from contextlib import asynccontextmanager
from typing import Optional

import numpy as np
import soundfile as sf
from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field

logging.basicConfig(
    level=logging.INFO,
    format="[MithiWorker] %(asctime)s %(levelname)s: %(message)s",
)
logger = logging.getLogger("mithi_worker")

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
LOCAL_CACHE_DIR = os.path.join(BASE_DIR, "model_cache")
ENV_MODEL_DIR = (os.environ.get("MITHI_MODEL_DIR") or "").strip()
if ENV_MODEL_DIR and os.path.isfile(os.path.join(ENV_MODEL_DIR, "run.py")):
    MODEL_DIR = os.path.abspath(ENV_MODEL_DIR)
elif ENV_MODEL_DIR and os.path.isfile(os.path.join(LOCAL_CACHE_DIR, "run.py")):
    logger.warning("Configured MITHI_MODEL_DIR (%s) not found; using cached weights at %s", ENV_MODEL_DIR, LOCAL_CACHE_DIR)
    MODEL_DIR = os.path.abspath(LOCAL_CACHE_DIR)
elif ENV_MODEL_DIR:
    MODEL_DIR = os.path.abspath(ENV_MODEL_DIR)
elif os.path.isfile("/models/mithi-v1-edge/run.py"):
    MODEL_DIR = "/models/mithi-v1-edge"
else:
    MODEL_DIR = os.path.abspath(LOCAL_CACHE_DIR)
REPO_ID = os.environ.get("MITHI_REPO_ID") or "Oomni/mithi-v1-edge"
DEVICE = os.environ.get("MITHI_DEVICE") or "cpu"
CPU_COUNT = max(1, os.cpu_count() or 2)
PARALLEL_WORKERS = max(1, min(int((os.environ.get("MITHI_PARALLEL_WORKERS") or "1").strip() or "1"), 4))
THREADS_ENV = (os.environ.get("MITHI_THREADS") or ("1" if PARALLEL_WORKERS >= 2 else str(min(CPU_COUNT, 2)))).strip()
WORKER_TOKEN = (os.environ.get("MITHI_WORKER_TOKEN") or "").strip()

MAX_PHONEMES = 130
TARGET_MERGE_PHONEMES = 95
MAX_SP_TOKENS = 280
TARGET_MERGE_SP_TOKENS = 220

REQUIRED_MODEL_FILES = [
    "run.py",
    "config.json",
    "decoder.safetensors",
    "writer.safetensors",
    "voices.safetensors",
    os.path.join("indic_encoder", "config.json"),
    os.path.join("indic_encoder", "model.safetensors"),
    os.path.join("indic_encoder", "old2new.npy"),
    os.path.join("indic_encoder", "spiece.model"),
]

VALID_SPEAKERS = (
    "satvik",
    "anirban",
    "nakul",
    "vasant",
    "siddhant",
    "charvi",
    "ahana",
    "vaidehi",
    "malini",
    "jahnavi",
)


def _trim_memory() -> None:
    """Release freed heap pages back to the OS on Linux to keep container RSS low."""
    try:
        libc = ctypes.CDLL("libc.so.6")
        libc.malloc_trim(0)
    except Exception:
        pass


def _attach_parent_death_signal() -> None:
    """Ensure worker terminates cleanly if parent Node process exits on Linux."""
    if os.environ.get("MITHI_DIE_WITH_PARENT") != "1":
        return
    try:
        libc = ctypes.CDLL("libc.so.6")
        PR_SET_PDEATHSIG = 1
        libc.prctl(PR_SET_PDEATHSIG, signal.SIGTERM)
    except Exception as exc:
        logger.debug("Could not set PR_SET_PDEATHSIG: %s", exc)


class MithiRuntime:
    def __init__(self) -> None:
        self.tts = None
        self.sample_rate = 24000
        self.load_lock = threading.Lock()
        self.g2p_lock = threading.Lock()
        self.infer_executor = ThreadPoolExecutor(max_workers=PARALLEL_WORKERS)
        self.status = "initializing"
        self.error: Optional[str] = None
        self.error_code: Optional[str] = None
        self.loaded_at: Optional[float] = None
        self._fe = None
        self._mp = None

    def _has_complete_weights(self) -> bool:
        return all(os.path.isfile(os.path.join(MODEL_DIR, rel)) for rel in REQUIRED_MODEL_FILES)

    def _ensure_weights_downloaded(self) -> None:
        if self._has_complete_weights():
            logger.info("Cached Mithi v1 Edge weights found at %s", MODEL_DIR)
            return

        logger.info("Downloading %s model weights into %s...", REPO_ID, MODEL_DIR)
        os.makedirs(MODEL_DIR, exist_ok=True)
        try:
            from huggingface_hub import snapshot_download

            snapshot_download(
                repo_id=REPO_ID,
                local_dir=MODEL_DIR,
                ignore_patterns=["onnx/*"],
            )
        except Exception as exc:
            self.error_code = "MODEL_DOWNLOAD_FAILED"
            raise RuntimeError(f"Failed to download Oomni/mithi-v1-edge weights: {exc}") from exc

        if not self._has_complete_weights():
            missing = [f for f in REQUIRED_MODEL_FILES if not os.path.isfile(os.path.join(MODEL_DIR, f))]
            self.error_code = "MISSING_MODEL_WEIGHTS"
            raise RuntimeError(f"Model directory is missing required Mithi files: {', '.join(missing)}")

    def load_once(self) -> None:
        with self.load_lock:
            if self.tts is not None:
                return
            self.status = "loading"
            self.error = None
            self.error_code = None
            try:
                t0 = time.time()
                self._ensure_weights_downloaded()

                if THREADS_ENV:
                    try:
                        import torch

                        if not hasattr(torch.jit, "script"):
                            def _jit_script_compat(obj=None, *args, **kwargs):
                                if obj is not None:
                                    return obj
                                return lambda inner: inner
                            torch.jit.script = _jit_script_compat

                        n_threads = max(1, int(THREADS_ENV))
                        torch.set_num_threads(n_threads)
                        try:
                            torch.set_num_interop_threads(1)
                        except RuntimeError:
                            pass
                        try:
                            torch.set_flush_denormal(True)
                        except Exception:
                            pass
                        logger.info(
                            "Configured PyTorch CPU threads=%d parallel_workers=%d (cpu_count=%d)",
                            n_threads,
                            PARALLEL_WORKERS,
                            CPU_COUNT,
                        )
                    except Exception as exc:
                        logger.warning("Failed to set MITHI_THREADS=%s: %s", THREADS_ENV, exc)

                if MODEL_DIR not in sys.path:
                    sys.path.insert(0, MODEL_DIR)

                from run import Mithi, SR
                import mithi_tts.frontend as fe
                import mithi_tts.prosody as mp
                from torch.nn.utils.parametrize import is_parametrized, remove_parametrizations

                tts = Mithi(model_dir=MODEL_DIR, device=DEVICE)
                removed = 0
                for mod in (tts.kokoro.text_encoder, tts.kokoro.decoder):
                    for m in mod.modules():
                        if is_parametrized(m, "weight"):
                            remove_parametrizations(m, "weight", leave_parametrized=True)
                            removed += 1

                self._fe = fe
                self._mp = mp
                self.tts = tts
                self.sample_rate = int(SR)
                self.status = "ready"
                self.loaded_at = time.time()
                _trim_memory()
                logger.info(
                    "Mithi v1 Edge loaded in %.2fs on device=%s (voices=%s, frozen_wn=%d)",
                    time.time() - t0,
                    DEVICE,
                    ",".join(self.tts.voices),
                    removed,
                )
            except Exception as exc:
                self.tts = None
                self.status = "error"
                self.error = str(exc)
                if not self.error_code:
                    self.error_code = "MODEL_LOAD_FAILED"
                logger.exception("Failed to load Mithi v1 Edge: %s", exc)
                raise

    def _safe_phonemize_piece(self, text: str, lang: str):
        """Returns (piece_text, norm, ps, sp_len, words, sp_ids, owner) or None if un-phonemizable."""
        fe = self._fe
        p = (text or "").strip()
        if not p or not re.search(r"[A-Za-z0-9\u0900-\u0DFF]", p):
            return None
        try:
            norm, ps = fe.phonemes(p, lang)
            if not ps or not ps.strip():
                return None
            words = fe.words_of(p, norm)
            sp_ids, owner = self.tts.text_enc.pieces(words)
            return (p, norm, ps, int(sp_ids.shape[0]), words, sp_ids, owner)
        except Exception as exc:
            logger.debug("Phonemize fallback triggered for slice (%s): %s", p[:40], exc)
            return None

    def _split_oversized_piece(self, text: str, lang: str) -> list:
        """Splits a long or unpunctuated piece into chunks fitting MAX_PHONEMES and MAX_SP_TOKENS using binary search."""
        words = [w for w in text.split() if w]
        if not words:
            return []

        results = []
        idx = 0
        n = len(words)

        while idx < n:
            # Exponential probe then binary search for largest word slice fitting limits
            est_step = max(1, min(n - idx, 25))
            lo = 1
            hi = min(n - idx, est_step)
            best_info = None

            cand_hi = " ".join(words[idx:idx + hi])
            info_hi = self._safe_phonemize_piece(cand_hi, lang)
            if info_hi is not None and len(info_hi[2]) <= MAX_PHONEMES and info_hi[3] <= MAX_SP_TOKENS:
                best_info = info_hi
                lo = hi
                while idx + lo < n:
                    nxt = min(n - idx, lo * 2)
                    cand_nxt = " ".join(words[idx:idx + nxt])
                    info_nxt = self._safe_phonemize_piece(cand_nxt, lang)
                    if info_nxt is not None and len(info_nxt[2]) <= MAX_PHONEMES and info_nxt[3] <= MAX_SP_TOKENS:
                        best_info = info_nxt
                        lo = nxt
                    else:
                        hi = nxt
                        break
                else:
                    hi = lo
            else:
                lo = 0

            # Binary search in (lo, hi) when hi did not fit
            left = lo + 1
            right = hi - 1
            while left <= right:
                mid = (left + right) // 2
                cand_mid = " ".join(words[idx:idx + mid])
                info_mid = self._safe_phonemize_piece(cand_mid, lang)
                if info_mid is not None and len(info_mid[2]) <= MAX_PHONEMES and info_mid[3] <= MAX_SP_TOKENS:
                    best_info = info_mid
                    lo = mid
                    left = mid + 1
                else:
                    right = mid - 1

            if best_info is not None and lo >= 1:
                results.append(best_info)
                idx += lo
            else:
                single = self._safe_phonemize_piece(words[idx], lang)
                if single is not None:
                    results.append(single)
                idx += 1

        return results

    def _prepare_pieces(self, clean_text: str, lang: str) -> list:
        """
        Prepares phoneme- and SentencePiece-bounded pieces sequentially under g2p_lock.
        Handles punctuated text, unpunctuated long strings, and short-sentence merging safely.
        """
        normalized = " ".join(clean_text.split())
        if lang == "or":
            normalized = normalized.replace("ୱ", "ବ")

        raw_sentences = [s.strip() for s in re.split(r"(?<=[.!?।॥])\s+", normalized) if s.strip()]
        if not raw_sentences:
            raw_sentences = [normalized]

        unit_items = []
        with self.g2p_lock:
            for sent in raw_sentences:
                if not re.search(r"[A-Za-z0-9\u0900-\u0DFF]", sent):
                    continue
                info = self._safe_phonemize_piece(sent, lang)
                if info is not None and len(info[2]) <= MAX_PHONEMES and info[3] <= MAX_SP_TOKENS:
                    unit_items.append(info)
                    continue

                # Try clause splitting first, then word splitting if needed
                clauses = [c.strip() for c in re.split(r"(?<=[,;:])\s+", sent) if c.strip()]
                if len(clauses) <= 1:
                    unit_items.extend(self._split_oversized_piece(sent, lang))
                    continue

                for clause in clauses:
                    c_info = self._safe_phonemize_piece(clause, lang)
                    if c_info is not None and len(c_info[2]) <= MAX_PHONEMES and c_info[3] <= MAX_SP_TOKENS:
                        unit_items.append(c_info)
                    else:
                        unit_items.extend(self._split_oversized_piece(clause, lang))

            if not unit_items:
                return []

            # Merge short adjacent items to reduce per-piece BERT + decoder call overhead
            merged = []
            cur_text = ""
            cur_info = None
            for item in unit_items:
                p_text, _, p_ps, p_sp, _, _, _ = item
                if cur_info is None:
                    cur_text = p_text
                    cur_info = item
                    continue

                if len(cur_info[2]) + len(p_ps) <= TARGET_MERGE_PHONEMES and cur_info[3] + p_sp <= TARGET_MERGE_SP_TOKENS:
                    cand = f"{cur_text} {p_text}"
                    cand_info = self._safe_phonemize_piece(cand, lang)
                    if cand_info is not None and len(cand_info[2]) <= MAX_PHONEMES and cand_info[3] <= MAX_SP_TOKENS:
                        cur_text = cand
                        cur_info = cand_info
                        continue

                merged.append((cur_info[0], cur_info[1], cur_info[2], cur_info[4], cur_info[5], cur_info[6]))
                cur_text = p_text
                cur_info = item

            if cur_info is not None:
                merged.append((cur_info[0], cur_info[1], cur_info[2], cur_info[4], cur_info[5], cur_info[6]))

            return merged

    def _fast_writer_sample(self, H, enc_ids, pause_ids, temp=0.8, top_p=0.9, max_breaths=None, head_temp=None, gen=None):
        import torch
        import torch.nn.functional as F

        mp = self._mp
        fe = self._fe
        writer = self.tts.writer
        dev = H.device
        d = writer.d
        layers = writer.dec.layers
        n_layers = len(layers)
        heads = layers[0].self_attn.num_heads
        head_dim = d // heads
        scale = head_dim ** -0.5
        s_enc = H.shape[1]

        mem_kv = []
        for layer in layers:
            mha = layer.multihead_attn
            w_kv = mha.in_proj_weight[d:]
            b_kv = mha.in_proj_bias[d:] if mha.in_proj_bias is not None else None
            kv = F.linear(H, w_kv, b_kv)
            k, v = kv.chunk(2, dim=-1)
            mem_kv.append((
                k.view(s_enc, heads, head_dim).permute(1, 2, 0).contiguous(),
                v.view(s_enc, heads, head_dim).permute(1, 0, 2).contiguous(),
            ))

        max_steps = len(enc_ids) * 2 + 8
        self_k = [torch.empty(heads, max_steps, head_dim, device=dev, dtype=H.dtype) for _ in range(n_layers)]
        self_v = [torch.empty(heads, max_steps, head_dim, device=dev, dtype=H.dtype) for _ in range(n_layers)]

        h_flat = H[0]
        tok_w = writer.tok.weight
        code_ws = [emb.weight for emb in writer.code_emb]
        prev_code_emb = writer.start.clone()
        zero_d = torch.zeros(d, device=dev, dtype=H.dtype)

        dec_ids, rows = [], []
        queue = [(int(t), i) for i, t in enumerate(enc_ids.tolist())]
        n_breath, prev_p5, prev_e3, step = 0, mp.REF_P, mp.REF_E, 0
        ht_map = head_temp or {}

        while queue:
            tok, i = queue.pop(0)
            dec_ids.append(tok)
            x = (h_flat[i] + tok_w[tok] + prev_code_emb).view(1, d)

            for l_idx, layer in enumerate(layers):
                xn = layer.norm1(x)
                sa = layer.self_attn
                qkv = F.linear(xn, sa.in_proj_weight, sa.in_proj_bias).view(3, heads, head_dim)
                q, k, v = qkv[0], qkv[1], qkv[2]
                sk = self_k[l_idx]
                sv = self_v[l_idx]
                sk[:, step, :] = k
                sv[:, step, :] = v
                scores_sa = torch.bmm(q.unsqueeze(1), sk[:, :step + 1, :].transpose(1, 2)) * scale
                attn_sa = torch.bmm(F.softmax(scores_sa, dim=-1), sv[:, :step + 1, :]).reshape(1, d)
                x = x + F.linear(attn_sa, sa.out_proj.weight, sa.out_proj.bias)

                xn2 = layer.norm2(x)
                mha = layer.multihead_attn
                q_ca = F.linear(
                    xn2,
                    mha.in_proj_weight[:d],
                    mha.in_proj_bias[:d] if mha.in_proj_bias is not None else None,
                ).view(heads, 1, head_dim)
                mk_t, mv = mem_kv[l_idx]
                scores_ca = torch.bmm(q_ca, mk_t) * scale
                attn_ca = torch.bmm(F.softmax(scores_ca, dim=-1), mv).reshape(1, d)
                x = x + F.linear(attn_ca, mha.out_proj.weight, mha.out_proj.bias)

                x = x + layer.linear2(layer.activation(layer.linear1(layer.norm3(x))))

            h = writer.dec_norm(x)[0]
            row = []
            acc = h
            next_prev_emb = zero_d.clone()

            for k_idx, head in enumerate(writer.depth):
                t = ht_map.get(mp.NAMES[k_idx], temp)
                if 2 <= k_idx <= 8 and row[mp.VOICED] == 0:
                    a = mp.PITCH_NONE if k_idx >= 4 else 0
                else:
                    logits = head(acc)
                    if t <= 0:
                        c = int(logits.argmax())
                    elif k_idx == mp.BREATH_NEXT or top_p >= 1.0:
                        probs = F.softmax(logits / t, -1)
                        c = int(torch.multinomial(probs, 1, generator=gen))
                    else:
                        probs = F.softmax(logits / t, -1)
                        sp, idx = probs.sort(descending=True)
                        keep = sp.cumsum(-1) - sp < top_p
                        sp = sp * keep
                        c = int(idx[torch.multinomial(sp / sp.sum(), 1, generator=gen)])
                    if 4 <= k_idx <= 11:
                        if k_idx == 4:
                            a = max(0, min(mp.N_ST - 1, prev_p5 + c - mp.D_P))
                        elif 5 <= k_idx <= 8:
                            a = max(0, min(mp.N_ST - 1, row[k_idx - 1] + c - mp.D_P))
                        elif k_idx == 9:
                            a = max(0, min(mp.N_E - 1, prev_e3 + c - mp.D_E))
                        else:
                            a = max(0, min(mp.N_E - 1, row[k_idx - 1] + c - mp.D_E))
                    else:
                        a = c
                if k_idx == mp.BREATH_NEXT and (
                    tok not in pause_ids
                    or tok == fe.BREATH_ID
                    or not queue
                    or (max_breaths is not None and n_breath >= max_breaths)
                ):
                    a = 0
                row.append(a)
                emb_vec = code_ws[k_idx][a]
                acc = acc + emb_vec
                next_prev_emb = next_prev_emb + emb_vec

            prev_code_emb = next_prev_emb
            rows.append(row)
            if row[mp.VOICED] == 1:
                prev_p5 = row[8]
            prev_e3 = row[11]
            if row[mp.BREATH_NEXT] == 1:
                queue.insert(0, (fe.BREATH_ID, i))
                n_breath += 1
            step += 1

        out = torch.tensor(rows)
        p5, breath = mp.abs_to_p5(out)
        return torch.tensor(dec_ids), torch.cat([p5, breath[:, None]], 1)

    def _synth_prepared_piece(self, item: tuple, lang: str, voice: str, seed: int):
        import torch

        fe = self._fe
        mp = self._mp
        tts = self.tts
        s, dev = tts.settings, tts.dev
        _p_text, _norm, ps, words, sp_ids, owner = item

        with torch.no_grad():
            gen = torch.Generator(device="cpu").manual_seed(int(seed))
            ids = torch.LongTensor([0, *[i for i in map(tts.vocab.get, ps) if i is not None], 0])
            tok_word, n_groups = fe.token_words(ids.tolist())
            if n_groups == len(words) and len(words) > 0:
                h_bert = tts.text_enc.bert(input_ids=sp_ids[None].to(tts.text_enc.old2new.device)).last_hidden_state[0]
                wv = torch.zeros(len(words), tts.text_enc.dim, device=h_bert.device, dtype=h_bert.dtype)
                cnt = torch.zeros(len(words), 1, device=h_bert.device, dtype=h_bert.dtype)
                sel = owner >= 0
                sel_dev = sel.to(h_bert.device)
                wv.index_add_(0, owner[sel].to(h_bert.device), h_bert[sel_dev])
                cnt.index_add_(0, owner[sel].to(h_bert.device), torch.ones(int(sel.sum()), 1, device=h_bert.device, dtype=h_bert.dtype))
                wv = wv / cnt.clamp(min=1)
                tw = torch.tensor(tok_word)
                word_vec, has = wv[tw.clamp(min=0)][None], (tw >= 0)[None].to(dev)
            else:
                word_vec = torch.zeros(1, len(ids), tts.text_enc.dim, device=dev)
                has = torch.zeros(1, len(ids), dtype=torch.bool, device=dev)

            x = ids[None].to(dev)
            spk = torch.tensor([tts.voices.index(voice)], device=dev)
            H = tts.writer.read(
                x,
                word_vec,
                has,
                spk,
                torch.tensor([mp.WRITER_LANGS.index(lang)], device=dev),
                torch.zeros_like(x, dtype=torch.bool),
            )
            head_temp = {k: s["voicing_temp"] for k in ("voiced", "uv0", "uv1")}
            dec_ids, codes = self._fast_writer_sample(
                H,
                ids,
                fe.PAUSE_IDS,
                temp=s["writer_temp"],
                top_p=s["writer_top_p"],
                head_temp=head_temp,
                gen=gen,
            )
            codes[[0, -1], 0] = codes[[0, -1], 0].clamp(max=s["edge_max"])
            dur, f0, en = mp.decode(codes[:, :mp.P5_COLS].numpy())
            f0 = f0 * np.float32(2 ** (s["pitch_shift"] / 12))
            y = dec_ids[None].to(dev)
            T = int(dur.sum())
            if T <= 0:
                return np.zeros(int(0.05 * self.sample_rate), np.float32)
            aln = torch.zeros(1, y.shape[1], T, device=dev)
            aln[
                0,
                torch.repeat_interleave(torch.arange(y.shape[1], device=dev), torch.from_numpy(dur).to(dev)),
                torch.arange(T, device=dev),
            ] = 1
            ref_bank = tts.packs[voice]
            ref = ref_bank[min(max(1, len(ps)), len(ref_bank)) - 1]
            h = tts.kokoro.text_encoder(y, torch.tensor([y.shape[1]], device=dev), torch.zeros_like(y, dtype=torch.bool)) @ aln
            audio = tts.kokoro.decoder(h, torch.from_numpy(f0)[None].to(dev), torch.from_numpy(en)[None].to(dev), ref[:, :128])
            return audio.squeeze().float().cpu().numpy()

    def _safe_synth_piece(self, item: tuple, lang: str, voice: str, seed: int):
        try:
            return self._synth_prepared_piece(item, lang, voice, seed)
        except MemoryError:
            raise
        except Exception as exc:
            logger.warning("Skipping/recovering Mithi piece (%s): %s", (item[0] or "")[:40], exc)
            return np.zeros(int(0.08 * self.sample_rate), np.float32)

    def synthesize_wav(self, text: str, voice: str, lang: str = "hi") -> bytes:
        if self.tts is None:
            raise RuntimeError(self.error or "Mithi model is not loaded.")

        if voice not in VALID_SPEAKERS or voice not in self.tts.voices:
            raise ValueError(f"Unsupported Mithi speaker ID '{voice}'.")

        clean_text = (text or "").strip()
        if not clean_text:
            raise ValueError("Text cannot be empty.")

        if not re.search(r"[A-Za-z0-9\u0900-\u0DFF]", clean_text):
            raise ValueError("Text contains no speakable characters.")

        items = self._prepare_pieces(clean_text, lang)
        if not items:
            raise ValueError("Mithi could not phonemize any speakable text from this input.")

        seed = self.tts.settings.get("seed", 0)
        silence = np.zeros(int(0.15 * self.sample_rate), np.float32)

        if PARALLEL_WORKERS <= 1 or len(items) == 1:
            raw_segs = [self._safe_synth_piece(it, lang, voice, seed) for it in items]
        else:
            raw_segs = list(
                self.infer_executor.map(
                    lambda it: self._safe_synth_piece(it, lang, voice, seed),
                    items,
                )
            )

        segments = []
        for seg in raw_segs:
            if seg is not None and isinstance(seg, np.ndarray) and seg.size > 0:
                seg_f32 = seg.astype(np.float32)
                if np.all(np.isfinite(seg_f32)):
                    if segments:
                        segments.append(silence)
                    segments.append(seg_f32)

        del raw_segs
        if not segments:
            raise ValueError("Mithi could not synthesize any valid audio segments from this input.")

        audio = np.clip(np.concatenate(segments), -1.0, 1.0)
        del segments

        if audio is None or not isinstance(audio, np.ndarray) or audio.size == 0:
            raise RuntimeError("Mithi model returned empty audio buffer.")

        if not np.all(np.isfinite(audio)):
            raise RuntimeError("Mithi model produced non-finite audio samples.")

        buf = io.BytesIO()
        sf.write(buf, audio, self.sample_rate, format="WAV", subtype="PCM_16")
        del audio
        wav_bytes = buf.getvalue()
        buf.close()

        if len(wav_bytes) <= 44 or wav_bytes[:4] != b"RIFF" or wav_bytes[8:12] != b"WAVE":
            raise RuntimeError("Generated WAV output failed RIFF/WAVE header integrity check.")

        gc.collect()
        _trim_memory()
        return wav_bytes


runtime = MithiRuntime()


class SynthesizeRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=100000)
    voice: str = Field(..., min_length=1, max_length=64)
    lang: str = Field(default="hi", min_length=2, max_length=8)


def _verify_token(x_mithi_worker_token: Optional[str]) -> None:
    if not WORKER_TOKEN:
        return
    if not x_mithi_worker_token or not hmac.compare_digest(x_mithi_worker_token.strip(), WORKER_TOKEN):
        raise HTTPException(
            status_code=401,
            detail={"code": "UNAUTHORIZED_WORKER", "message": "Invalid or missing internal Mithi worker token."},
        )


@asynccontextmanager
async def lifespan(_app: FastAPI):
    _attach_parent_death_signal()
    try:
        runtime.load_once()
    except Exception:
        # Keep HTTP server alive so /health and /synthesize report structured load error
        pass
    yield


app = FastAPI(title="VOXIA Mithi v1 Edge Inference Worker", version="1.0.0", lifespan=lifespan)


@app.exception_handler(HTTPException)
async def custom_http_exception_handler(_request: Request, exc: HTTPException):
    if isinstance(exc.detail, dict):
        return JSONResponse(status_code=exc.status_code, content={"success": False, "error": exc.detail})
    return JSONResponse(
        status_code=exc.status_code,
        content={"success": False, "error": {"code": "WORKER_HTTP_ERROR", "message": str(exc.detail)}},
    )


@app.get("/health")
def health():
    is_ready = runtime.status == "ready" and runtime.tts is not None
    payload = {
        "success": is_ready,
        "status": runtime.status,
        "model": "mithi-v1-edge",
        "modelLoaded": is_ready,
        "device": DEVICE,
        "sampleRate": runtime.sample_rate,
        "channels": 1,
        "voices": list(runtime.tts.voices) if runtime.tts is not None else list(VALID_SPEAKERS),
        "errorCode": runtime.error_code,
        "error": runtime.error,
    }
    return JSONResponse(status_code=200 if is_ready else 503, content=payload)


@app.get("/voices")
def get_voices(x_mithi_worker_token: Optional[str] = Header(default=None)):
    _verify_token(x_mithi_worker_token)
    voices = list(runtime.tts.voices) if runtime.tts is not None else list(VALID_SPEAKERS)
    return {"success": True, "voices": voices, "sampleRate": runtime.sample_rate, "channels": 1}


@app.post("/synthesize")
async def synthesize(
    payload: SynthesizeRequest,
    x_mithi_worker_token: Optional[str] = Header(default=None),
):
    _verify_token(x_mithi_worker_token)

    if runtime.tts is None:
        raise HTTPException(
            status_code=503,
            detail={
                "code": runtime.error_code or "MITHI_MODEL_NOT_LOADED",
                "message": runtime.error or "Mithi v1 Edge model is not loaded yet.",
            },
        )

    voice = payload.voice.strip().lower()
    lang = payload.lang.strip().lower()
    text = payload.text.strip()

    if voice not in VALID_SPEAKERS:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "INVALID_SPEAKER",
                "message": f"Invalid Mithi speaker ID '{payload.voice}'. Allowed speakers: {', '.join(VALID_SPEAKERS)}",
            },
        )

    if lang not in runtime.tts.LANGS:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "UNSUPPORTED_LANGUAGE",
                "message": f"Unsupported Mithi language '{payload.lang}'.",
            },
        )

    if not text:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "INVALID_TEXT",
                "message": "Text cannot be empty or whitespace.",
            },
        )

    try:
        wav_bytes = await asyncio.to_thread(runtime.synthesize_wav, text, voice, lang)
    except ValueError as exc:
        raise HTTPException(
            status_code=400,
            detail={"code": "INVALID_MITHI_INPUT", "message": str(exc)},
        ) from exc
    except MemoryError as exc:
        raise HTTPException(
            status_code=507,
            detail={"code": "MITHI_OUT_OF_MEMORY", "message": "Mithi worker exhausted available memory during synthesis."},
        ) from exc
    except Exception as exc:
        msg = str(exc) or "Mithi inference failed."
        if "cannot reshape" in msg.lower() or "size of tensor" in msg.lower() or "empty" in msg.lower():
            raise HTTPException(
                status_code=422,
                detail={
                    "code": "INVALID_HINDI_TEXT",
                    "message": f"Mithi could not phonemize or synthesize the supplied text: {msg}",
                },
            ) from exc
        logger.exception("Mithi synthesis error for voice=%s lang=%s", voice, lang)
        raise HTTPException(
            status_code=500,
            detail={"code": "MITHI_SYNTHESIS_FAILED", "message": msg},
        ) from exc

    return Response(
        content=wav_bytes,
        media_type="audio/wav",
        headers={
            "X-Audio-Sample-Rate": str(runtime.sample_rate),
            "X-Audio-Channels": "1",
            "X-Mithi-Voice": voice,
            "X-Mithi-Lang": lang,
        },
    )


if __name__ == "__main__":
    import uvicorn

    host = os.environ.get("MITHI_WORKER_HOST", "127.0.0.1")
    port = int(os.environ.get("MITHI_WORKER_PORT", os.environ.get("PORT", "8765")))
    uvicorn.run(app, host=host, port=port, log_level="info")
