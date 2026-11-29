"""Purged k-fold splitting with an embargo window.

Financial labels overlap in time: a label built from bars t..t+h shares
information with every neighbouring label. Ordinary k-fold therefore leaks
when a training bar sits just before a test block. Purged k-fold removes
training bars whose label horizon reaches into the test block (the purge)
and an embargo of bars immediately after the block, so the test fold cannot
be predicted from information the fit already saw.

This module is pure index arithmetic. It knows nothing about strategies; the
walk-forward evaluator uses it to choose which bars a fit may see.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

DEFAULT_EMBARGO_PCT = 0.01


class LeakageError(AssertionError):
    """Raised when a fit could see bars that overlap its scored test slice."""


@dataclass(frozen=True)
class PurgedFold:
    fold: int
    test_lo: int          # inclusive bar index
    test_hi: int          # exclusive bar index
    train_idx: np.ndarray  # sorted, unique bar indices the fit may use
    purged: int           # train bars removed before the block (label horizon)
    embargoed: int        # train bars removed after the block


def embargo_bars(n: int, embargo_pct: float) -> int:
    if not 0.0 <= embargo_pct <= 0.2:
        raise ValueError("embargo_pct must be within [0, 0.2]")
    return int(round(n * float(embargo_pct)))


def purged_kfold_splits(
    n: int,
    n_splits: int,
    *,
    purge_len: int,
    embargo_pct: float = DEFAULT_EMBARGO_PCT,
) -> list[PurgedFold]:
    """Split ``n`` bars into ``n_splits`` contiguous test blocks.

    For block ``[lo, hi)`` the training set is every other bar except the
    ``purge_len`` bars before ``lo`` and the embargo bars after ``hi``.
    """
    if n_splits < 2:
        raise ValueError("n_splits must be >= 2")
    if purge_len < 0:
        raise ValueError("purge_len must be >= 0")
    if n < n_splits * 4:
        raise ValueError(f"not enough bars for {n_splits} purged folds: {n}")
    emb = embargo_bars(n, embargo_pct)
    bounds = np.linspace(0, n, n_splits + 1).astype(int)
    folds: list[PurgedFold] = []
    for k in range(n_splits):
        lo, hi = int(bounds[k]), int(bounds[k + 1])
        pur_lo = max(0, lo - int(purge_len))
        emb_hi = min(n, hi + emb)
        all_idx = np.arange(n)
        excluded = (all_idx >= pur_lo) & (all_idx < emb_hi)
        train_idx = all_idx[~excluded]
        purged = int(lo - pur_lo)
        embargoed = int(emb_hi - hi)
        folds.append(PurgedFold(
            fold=k, test_lo=lo, test_hi=hi, train_idx=train_idx,
            purged=purged, embargoed=embargoed,
        ))
    return folds


def assert_no_leakage(folds: list[PurgedFold], *, n: int) -> None:
    """Tripwire: no training bar may fall inside a fold's purge or embargo
    window, and no training bar may fall inside its own test block.
    """
    for f in folds:
        test = np.arange(f.test_lo, f.test_hi)
        overlap = np.intersect1d(f.train_idx, test)
        if overlap.size:
            raise LeakageError(
                f"fold {f.fold}: {overlap.size} training bars inside the test block"
            )
        if f.train_idx.size and (np.any(f.train_idx < 0) or np.any(f.train_idx >= n)):
            raise LeakageError(f"fold {f.fold}: training index out of range")
        if f.purged > 0:
            lo_zone = np.arange(f.test_lo - f.purged, f.test_lo)
            if np.intersect1d(f.train_idx, lo_zone).size:
                raise LeakageError(f"fold {f.fold}: purge window still in training set")
        if f.embargoed > 0:
            hi_zone = np.arange(f.test_hi, f.test_hi + f.embargoed)
            if np.intersect1d(f.train_idx, hi_zone).size:
                raise LeakageError(f"fold {f.fold}: embargo window still in training set")
