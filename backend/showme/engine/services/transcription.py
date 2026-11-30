"""Whisper transcription service.

Backend tier:
  0) :class:`showme.whisper_analyzer.WhisperAnalyzer` (in-process
     ``openai/whisper-large-v3`` singleton — the recommended path now that
     the model is bundled inside the .app)
  1) ``whisper`` (OpenAI's official open-weight Python package, CPU-friendly)
  2) ``faster-whisper`` (CTranslate2 backend, 4× faster on CPU)
  3) OpenAI API (``OPENAI_API_KEY`` + ``audio.transcriptions``)
  4) ``stub`` returns empty text with status ``provider_unavailable``

Cache: SHA-256(audio_bytes) → runtime/transcripts/<hash>.txt — checked
*before* any tier runs so a previously-transcribed file never re-pays the
large-v3 cost. The cache file is the plain transcript text; we re-wrap it
in the standard envelope on read.

The ``model_name`` parameter is honoured ONLY when the call lands on a
fallback tier — Tier 0 always uses large-v3 because that is the singleton
the rest of the app shares. Pass ``use_singleton=False`` (or set
``SHOWME_WHISPER_SINGLETON=0``) to force the legacy tiered path, e.g. for
tests that need a deterministic fake-pipeline backend.
"""

from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import logging
import os
import socket
import tempfile
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from showme.app_paths import runtime_path

LOG = logging.getLogger("showme.transcription")


class UnsafeURLError(ValueError):
    """Raised when a user-supplied audio URL targets a non-public address."""


def _assert_public_url(url: str) -> str:
    """Reject URLs that could drive a server-side request forgery (SSRF).

    Requires an ``http``/``https`` scheme and resolves the hostname, rejecting
    if ANY resolved IP is private, loopback, link-local, reserved, multicast or
    otherwise non-global. ``file://`` and every other scheme are refused.
    Returns the first validated address; the caller connects to that address
    (see :func:`_pinned_target`), so the connect cannot re-resolve the name.
    """
    parts = urlsplit(url)
    scheme = (parts.scheme or "").lower()
    if scheme not in ("http", "https"):
        raise UnsafeURLError(f"disallowed scheme: {scheme or '(none)'!r}")
    host = parts.hostname
    if not host:
        raise UnsafeURLError("missing host")

    # Resolve every A/AAAA record; a hostname can map to multiple addresses
    # (and DNS rebinding can hide an internal one behind a public-looking name).
    try:
        infos = socket.getaddrinfo(host, parts.port or (443 if scheme == "https" else 80),
                                   proto=socket.IPPROTO_TCP)
    except socket.gaierror as exc:
        raise UnsafeURLError(f"cannot resolve host {host!r}: {str(exc) or type(exc).__name__}") from exc
    if not infos:
        raise UnsafeURLError(f"host {host!r} did not resolve")

    validated: list[str] = []
    for info in infos:
        sockaddr = info[4]
        ip_str = sockaddr[0]
        try:
            ip = ipaddress.ip_address(ip_str)
        except ValueError as exc:  # pragma: no cover - getaddrinfo returns valid IPs
            raise UnsafeURLError(f"unparseable address {ip_str!r}") from exc
        if (
            ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_reserved
            or ip.is_multicast
            or ip.is_unspecified
            or not ip.is_global
        ):
            raise UnsafeURLError(
                f"host {host!r} resolves to non-public address {ip_str}"
            )
        validated.append(ip_str)
    return validated[0]


def _pinned_target(url: str) -> tuple[str, dict[str, str], dict[str, Any]]:
    """Validate ``url`` and build a request pinned to the checked address.

    SSRF#7 (DNS rebinding): validating the name and then letting httpx resolve
    it again leaves a window in which the second lookup returns an internal
    address. The request is sent to the validated IP instead, with the original
    Host header and the hostname as SNI, so TLS still checks the certificate
    against the name and the socket never re-resolves it.
    """
    ip = _assert_public_url(url)
    parts = urlsplit(url)
    host = parts.hostname or ""
    port = parts.port
    literal = f"[{ip}]" if ":" in ip else ip
    netloc = f"{literal}:{port}" if port else literal
    host_literal = f"[{host}]" if ":" in host else host
    host_header = f"{host_literal}:{port}" if port else host_literal
    return parts._replace(netloc=netloc).geturl(), {"Host": host_header}, {"sni_hostname": host}


def _media_base_dirs() -> list[Path]:
    """Directories a local ``audio_path`` is allowed to live under.

    Legitimate local-file transcription targets the app cache/runtime tree and
    the OS temp dir (``transcribe_url`` writes downloads there). Anything that
    resolves outside ALL of these is rejected as a traversal attempt.
    """
    bases: list[Path] = []
    try:
        bases.append(_cache_dir().resolve())
    except Exception:  # pragma: no cover - cache dir creation is best-effort
        pass
    try:
        bases.append(runtime_path(".placeholder").parent.resolve())
    except Exception:  # pragma: no cover
        pass
    bases.append(Path(tempfile.gettempdir()).resolve())
    # De-dup while preserving order.
    seen: set[str] = set()
    uniq: list[Path] = []
    for b in bases:
        s = str(b)
        if s not in seen:
            seen.add(s)
            uniq.append(b)
    return uniq


def _resolve_contained_audio_path(audio_path: str | Path) -> Path:
    """Resolve ``audio_path`` and ensure it stays inside an allowed base dir.

    Raises :class:`ValueError` for absolute paths / ``..`` traversal / any path
    that escapes the allowed media bases (cache, runtime, OS temp).
    """
    resolved = Path(audio_path).resolve()
    for base in _media_base_dirs():
        if resolved == base or resolved.is_relative_to(base):
            return resolved
    raise ValueError(
        f"audio_path {audio_path!r} escapes the allowed media directories"
    )


def _cache_dir() -> Path:
    base = runtime_path("transcripts/.placeholder").parent
    base.mkdir(parents=True, exist_ok=True)
    return base


def _cache_key(audio_bytes: bytes) -> str:
    return hashlib.sha256(audio_bytes).hexdigest()[:32]


def _cache_path(key: str) -> Path:
    return _cache_dir() / f"{key}.txt"


FALLBACK_MODEL_ENV = "SHOWME_WHISPER_FALLBACK_MODEL"
DEFAULT_FALLBACK_MODEL = "base"


def fallback_model_name() -> str:
    """Model for the fallback tiers (1 and 2). Tier 0 always uses the large-v3 singleton.

    Set SHOWME_WHISPER_FALLBACK_MODEL (for example ``small`` or ``large-v3``) to trade
    speed against accuracy. The value is read here, so a change applies to the next call.
    """
    value = (os.environ.get(FALLBACK_MODEL_ENV) or "").strip()
    return value or DEFAULT_FALLBACK_MODEL


async def transcribe(audio_path: str | Path,
                      *, language: str | None = None,
                      model_name: str | None = None,
                      use_singleton: bool | None = None,
                      allow_cloud: bool = True) -> dict[str, Any]:
    """Transcribe a local audio file (.mp3/.m4a/.wav). Returns
    ``{text, language, model, segments}``.

    The Whisper large-v3 singleton (Tier 0) is consulted first when
    available. Pass ``use_singleton=False`` to force the legacy tiered
    path. The ``model_name`` argument is honoured only when the call lands
    on Tier 1+ — the singleton is pinned to large-v3.

    ``allow_cloud=False`` refuses the OpenAI tier (Tier 3): the audio then
    never leaves the machine, and the result is an honest unavailable state
    when no local tier can transcribe it. Wake listening always passes it.
    """
    try:
        p = _resolve_contained_audio_path(audio_path)
    except ValueError as exc:
        LOG.warning("transcribe: rejected audio_path %r: %s", audio_path, exc)
        return {"error": f"audio_path rejected: {str(exc) or type(exc).__name__}"}
    if not p.exists():
        return {"error": f"file not found: {p}"}
    audio = p.read_bytes()
    key = _cache_key(audio)
    cache = _cache_path(key)
    if cache.exists():
        try:
            cached_text = cache.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            # A cache file written under the old locale codec (cp1254) is
            # not UTF-8: treat it as a miss so the audio is re-transcribed
            # instead of failing the whole call.
            LOG.warning("transcript cache %s is not UTF-8; re-transcribing", cache.name)
        else:
            return {"text": cached_text, "model": "cache", "language": language}

    if use_singleton is None:
        use_singleton = os.environ.get("SHOWME_WHISPER_SINGLETON", "1") != "0"

    # Tier 0: shared large-v3 singleton. We only call it when it is
    # already loaded — if the lifespan warmup hasn't completed yet (or the
    # model failed to load entirely) we fall through to the legacy tiers
    # so the caller still gets a real transcript on first cold-boot rather
    # than a "warmup pending" stub from a service-tier entrypoint.
    if use_singleton:
        try:
            from showme.whisper_analyzer import WhisperAnalyzer  # noqa: PLC0415
            # instance() builds the model when it is not loaded yet, which takes minutes
            # while warmup holds the load lock: run it off the event loop.
            analyzer = await asyncio.to_thread(WhisperAnalyzer.instance)
            if analyzer is not None:
                envelope = await analyzer.transcribe(p, language=language)
                text = (envelope.get("text") or "").strip()
                if text:
                    cache.parent.mkdir(parents=True, exist_ok=True)
                    cache.write_text(text, encoding="utf-8")
                return {
                    "text": text,
                    "language": envelope.get("language") or language,
                    "model": f"whisper:{envelope.get('model','whisper-large-v3')}",
                    "segments": envelope.get("chunks", [])[:50],
                }
        except Exception:
            LOG.warning("transcribe tier0 (whisper singleton) failed; "
                        "falling through to legacy tiers", exc_info=True)

    model_name = model_name or fallback_model_name()

    # Tier 1: whisper.cpp / openai-whisper
    try:
        import whisper  # type: ignore

        # HNT-06: load_model + transcribe are heavy synchronous calls —
        # run them off the event loop so the sidecar's other endpoints
        # stay responsive while Whisper works.
        result = await asyncio.to_thread(
            lambda: whisper.load_model(model_name).transcribe(str(p), language=language)
        )
        text = result.get("text", "").strip()
        cache.parent.mkdir(parents=True, exist_ok=True)
        cache.write_text(text, encoding="utf-8")
        return {"text": text, "language": result.get("language"),
                "model": f"whisper:{model_name}",
                "segments": result.get("segments", [])[:50]}
    except Exception:
        LOG.warning("transcribe tier1 (openai-whisper) failed; "
                    "falling through to faster-whisper", exc_info=True)

    # Tier 2: faster-whisper
    try:
        from faster_whisper import WhisperModel  # type: ignore

        def _tier2() -> tuple[list[Any], Any]:
            m = WhisperModel(model_name, device="cpu", compute_type="int8")
            segments, info = m.transcribe(str(p), language=language)
            return list(segments), info

        # HNT-06: same off-loop treatment as Tier 1.
        seg_list, info = await asyncio.to_thread(_tier2)
        text = " ".join(s.text for s in seg_list).strip()
        cache.parent.mkdir(parents=True, exist_ok=True)
        cache.write_text(text, encoding="utf-8")
        return {"text": text, "language": info.language,
                "model": f"faster-whisper:{model_name}",
                "segments": [{"start": s.start, "end": s.end, "text": s.text}
                              for s in seg_list[:50]]}
    except Exception:
        LOG.warning("transcribe tier2 (faster-whisper) failed; "
                    "falling through to OpenAI API / stub", exc_info=True)

    # Tier 3: OpenAI Whisper API
    if allow_cloud and os.environ.get("OPENAI_API_KEY"):
        try:
            from openai import AsyncOpenAI  # type: ignore
            client = AsyncOpenAI()
            with p.open("rb") as f:
                resp = await client.audio.transcriptions.create(
                    model="whisper-1", file=f, language=language,
                )
            text = getattr(resp, "text", "") or ""
            cache.parent.mkdir(parents=True, exist_ok=True)
            cache.write_text(text, encoding="utf-8")
            return {"text": text, "model": "openai:whisper-1",
                    "language": language}
        except Exception as e:
            return {"error": f"openai whisper: {str(e) or type(e).__name__}"}

    # DATA POLICY: no placeholder text is returned as a transcript. Callers
    # (TRAN/TRQA/TSAR) read "text", so it stays empty and the reason is explicit.
    if not allow_cloud:
        return {"text": "", "model": "stub", "status": "provider_unavailable",
                "error": "no local transcription backend is ready; the cloud tier is not used "
                         "for this request"}
    return {"text": "", "model": "stub", "status": "provider_unavailable",
            "error": "no transcription backend: install whisper or set OPENAI_API_KEY"}


async def transcribe_url(url: str, *, language: str | None = None,
                          model_name: str | None = None,
                          use_singleton: bool | None = None) -> dict[str, Any]:
    """Download an audio URL into a tmp file and transcribe.

    See :func:`transcribe` for the ``use_singleton`` / ``model_name`` rules.
    """
    import httpx

    # SSRF guard: every hop (the URL and each redirect target) is validated and
    # pinned to the checked address by _pinned_target before a socket is opened,
    # and httpx never auto-follows a redirect into an internal host.
    current = url
    try:
        async with httpx.AsyncClient(timeout=120, follow_redirects=False) as cli:
            for _ in range(5):  # bounded redirect chain
                # Each hop is validated and then connected to the checked IP.
                pinned, headers, extensions = _pinned_target(current)
                r = await cli.get(pinned, headers=headers, extensions=extensions)
                if r.is_redirect:
                    location = r.headers.get("location")
                    if not location:
                        raise UnsafeURLError("redirect without Location header")
                    current = str(httpx.URL(current).join(location))
                    continue
                r.raise_for_status()
                content = r.content
                break
            else:
                raise UnsafeURLError("too many redirects")
    except UnsafeURLError as exc:
        LOG.warning("transcribe_url: redirect rejected for %r: %s", url, exc)
        return {"error": f"url rejected: {str(exc) or type(exc).__name__}"}
    except Exception as e:
        return {"error": f"download: {str(e) or type(e).__name__}"}
    suffix = url.rsplit(".", 1)[-1].lower()
    if suffix not in ("mp3", "m4a", "wav", "ogg", "flac"):
        suffix = "mp3"
    with tempfile.NamedTemporaryFile(suffix=f".{suffix}", delete=False) as f:
        f.write(content)
        tmp = f.name
    try:
        return await transcribe(
            tmp,
            language=language,
            model_name=model_name,
            use_singleton=use_singleton,
        )
    finally:
        try:
            os.unlink(tmp)
        except Exception:
            pass
