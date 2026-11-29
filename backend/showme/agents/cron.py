"""Five-field cron expressions for scheduled agent queries (no third-party deps).

Format: ``minute hour day-of-month month day-of-week``. Each field accepts
``*``, a number, a range ``a-b``, a list ``a,b,c``, and a step ``*/n`` or
``a-b/n``. Day-of-week runs 0-7 where 0 and 7 are both Sunday. Aliases:
``@hourly``, ``@daily`` (09:00), ``@weekly`` (Monday 09:00) and ``@weekdays``
(Monday to Friday 09:00).

Matching follows the usual cron rule: when both day-of-month and day-of-week
are restricted, a day matches if either one matches; otherwise both must.

Times are the local wall clock of the machine running showMe. A run that
falls into a daylight-saving gap is simply skipped for that day.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date, datetime, timedelta

MAX_EXPRESSION_CHARS = 100
_LOOKAHEAD_DAYS = 366 * 5
_DIGITS_RE = re.compile(r"[0-9]+")  # ASCII only: str.isdigit() accepts superscripts that int() rejects

ALIASES: dict[str, str] = {
    "@hourly": "0 * * * *",
    "@daily": "0 9 * * *",
    "@weekly": "0 9 * * 1",
    "@weekdays": "0 9 * * 1-5",
}

# (name, low, high) for minute, hour, day-of-month, month, day-of-week.
_FIELDS: tuple[tuple[str, int, int], ...] = (
    ("minute", 0, 59),
    ("hour", 0, 23),
    ("day of month", 1, 31),
    ("month", 1, 12),
    ("day of week", 0, 7),
)


class CronError(ValueError):
    """The expression is not valid cron; the message is safe to show."""


@dataclass(frozen=True)
class CronSpec:
    expression: str
    minutes: frozenset[int]
    hours: frozenset[int]
    days: frozenset[int]
    months: frozenset[int]
    weekdays: frozenset[int]
    days_restricted: bool
    weekdays_restricted: bool


def _parse_field(text: str, name: str, low: int, high: int) -> frozenset[int]:
    values: set[int] = set()
    for part in text.split(","):
        base, has_step, step_text = part.partition("/")
        if has_step:
            if not _DIGITS_RE.fullmatch(step_text) or int(step_text) < 1:
                raise CronError(f"{name}: step must be a whole number of at least 1")
            step = int(step_text)
        else:
            step = 1
        if base == "*":
            start, end = low, high
        elif "-" in base:
            left, _, right = base.partition("-")
            if not (_DIGITS_RE.fullmatch(left) and _DIGITS_RE.fullmatch(right)):
                raise CronError(f"{name}: '{part}' is not a range")
            start, end = int(left), int(right)
        elif _DIGITS_RE.fullmatch(base):
            start = int(base)
            end = high if has_step else start
        else:
            raise CronError(f"{name}: '{part}' is not a number, range or *")
        if start < low or end > high or start > end:
            raise CronError(f"{name}: values must be between {low} and {high}")
        values.update(range(start, end + 1, step))
    return frozenset(values)


def parse_cron(expression: str) -> CronSpec:
    """Parse and validate an expression. Raises :class:`CronError`."""
    if not isinstance(expression, str):
        raise CronError("cron must be text")
    text = expression.strip()
    if not text:
        raise CronError("cron is empty")
    if len(text) > MAX_EXPRESSION_CHARS:
        raise CronError(f"cron must be at most {MAX_EXPRESSION_CHARS} characters")
    text = ALIASES.get(text.lower(), text)
    parts = text.split()
    if len(parts) != 5:
        raise CronError("cron needs five fields: minute hour day-of-month month day-of-week")
    parsed = [
        _parse_field(raw, name, low, high)
        for raw, (name, low, high) in zip(parts, _FIELDS, strict=True)
    ]
    weekdays = frozenset(0 if d == 7 else d for d in parsed[4])
    return CronSpec(
        expression=text,
        minutes=parsed[0],
        hours=parsed[1],
        days=parsed[2],
        months=parsed[3],
        weekdays=weekdays,
        days_restricted=parts[2] != "*",
        weekdays_restricted=parts[4] != "*",
    )


def _day_matches(spec: CronSpec, day: date) -> bool:
    if day.month not in spec.months:
        return False
    # Python: Monday=0 .. Sunday=6; cron: Sunday=0 .. Saturday=6.
    dow_ok = ((day.weekday() + 1) % 7) in spec.weekdays
    dom_ok = day.day in spec.days
    if spec.days_restricted and spec.weekdays_restricted:
        return dom_ok or dow_ok
    if spec.days_restricted:
        return dom_ok
    if spec.weekdays_restricted:
        return dow_ok
    return True


def next_run_after(spec: CronSpec, after: datetime) -> datetime:
    """The first local wall-clock minute strictly after ``after`` that matches.

    ``after`` may be naive (local wall clock) or aware; the result is returned
    as an aware datetime in the local timezone.
    """
    local = after.astimezone().replace(tzinfo=None) if after.tzinfo else after
    start = local.replace(second=0, microsecond=0) + timedelta(minutes=1)
    day = start.date()
    for _ in range(_LOOKAHEAD_DAYS):
        if _day_matches(spec, day):
            for hour in sorted(spec.hours):
                for minute in sorted(spec.minutes):
                    candidate = datetime(day.year, day.month, day.day, hour, minute)
                    if candidate >= start:
                        return candidate.astimezone()
        day += timedelta(days=1)
    raise CronError("cron never matches a date")


__all__ = ["ALIASES", "CronError", "CronSpec", "next_run_after", "parse_cron"]
