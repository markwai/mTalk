#!/usr/bin/env python3
"""Allocate a monotonic iOS build number for the local mTalk checkout."""

from __future__ import annotations

import argparse
import fcntl
import os
import re
import tempfile
from pathlib import Path


INTEGER = re.compile(r"[0-9]+\Z")


def parse_number(raw: str, label: str) -> int:
    value = raw.strip()
    if not INTEGER.fullmatch(value):
        raise ValueError(f"{label} must be a positive integer")
    number = int(value, 10)
    if number <= 0:
        raise ValueError(f"{label} must be a positive integer")
    return number


def read_last_number(path: Path) -> int:
    try:
        return parse_number(path.read_text(), "the saved iOS build number")
    except FileNotFoundError:
        return 0


def save_number(path: Path, number: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w") as output:
            output.write(f"{number}\n")
        os.replace(temporary, path)
    except BaseException:
        try:
            os.close(fd)
        except OSError:
            pass
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
        raise


def allocate(state: Path, current: str, override: str | None) -> int:
    state.parent.mkdir(parents=True, exist_ok=True)
    with state.with_name(f"{state.name}.lock").open("a+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        last = read_last_number(state)
        if current.strip():
            last = max(last, parse_number(current, "the existing iOS build number"))
        if override is not None:
            number = parse_number(override, "MTALK_IOS_BUILD_NUMBER")
            if number <= last:
                raise ValueError(
                    f"MTALK_IOS_BUILD_NUMBER must be greater than the last local build number ({last})"
                )
        else:
            number = last + 1
        save_number(state, number)
        return number


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--state", required=True, type=Path)
    parser.add_argument("--current", default="")
    parser.add_argument("--override")
    args = parser.parse_args()
    try:
        print(allocate(args.state, args.current, args.override))
    except ValueError as error:
        parser.error(str(error))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
