#!/usr/bin/env python3
"""
remote_agent.py — Agent remote desktop Jarvis (Jambrong).

Dua arah:
  - stdout : frame layar (packet binary length-prefixed) -> dibaca remote_desktop.js
  - stdin  : perintah JSON per baris (config / move / click / key / text / ...)

Protokol packet stdout:
  [4 byte uint32 BE: total_len] [1 byte kind] [payload (total_len-1 byte)]
    kind 1 = JPEG frame
    kind 2 = JSON meta (ukuran layar / monitor)
    kind 3 = JSON log / error

Didesain buat dipakai sebagai proses panjang (bukan spawn per frame),
biar capture bisa ~8-15 fps tanpa overhead startup Python.
"""

import sys
import io
import json
import time
import struct
import threading
import ctypes
from ctypes import wintypes

# ---------- DPI awareness (biar koordinat & capture presisi) ----------
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    try:
        ctypes.windll.user32.SetProcessDPIAware()
    except Exception:
        pass

import mss
from PIL import Image

OUT = sys.stdout.buffer
OUT_LOCK = threading.Lock()

KIND_FRAME = 1
KIND_META = 2
KIND_LOG = 3


def emit(kind, payload: bytes):
    with OUT_LOCK:
        try:
            OUT.write(struct.pack(">IB", len(payload) + 1, kind))
            OUT.write(payload)
            OUT.flush()
        except Exception:
            # stdout putus (parent mati) -> keluar diam-diam
            try:
                sys.exit(0)
            except Exception:
                pass


def log(msg, is_error=False):
    key = "error" if is_error else "log"
    emit(KIND_LOG, json.dumps({key: str(msg)[:400]}).encode("utf-8"))


# ---------- Win32 input ----------
u32 = ctypes.windll.user32

MOUSEEVENTF = {
    "left": (0x0002, 0x0004),
    "right": (0x0008, 0x0010),
    "middle": (0x0020, 0x0040),
}
WHEEL = 0x0800
HWHEEL = 0x01000

ULONG_PTR = ctypes.c_size_t


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", wintypes.WORD),
        ("wScan", wintypes.WORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", wintypes.LONG),
        ("dy", wintypes.LONG),
        ("mouseData", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [
        ("uMsg", wintypes.DWORD),
        ("wParamL", wintypes.WORD),
        ("wParamH", wintypes.WORD),
    ]


class INPUTUNION(ctypes.Union):
    _fields_ = [("ki", KEYBDINPUT), ("mi", MOUSEINPUT), ("hi", HARDWAREINPUT)]


class INPUT(ctypes.Structure):
    _anonymous_ = ("u",)
    _fields_ = [("type", wintypes.DWORD), ("u", INPUTUNION)]


INPUT_KEYBOARD = 1
KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_UNICODE = 0x0004

S = {"fps": 8, "quality": 55, "scale": 0.6, "monitor": 1}
SCREEN = {"left": 0, "top": 0, "width": 1920, "height": 1080}
VIEWERS = threading.Event()
STOP = threading.Event()


def screen_point(nx, ny):
    """Normalized (0..1) -> koordinat layar absolut."""
    x = int(SCREEN["left"] + max(0.0, min(1.0, float(nx))) * SCREEN["width"])
    y = int(SCREEN["top"] + max(0.0, min(1.0, float(ny))) * SCREEN["height"])
    return x, y


def move_to(nx, ny):
    x, y = screen_point(nx, ny)
    u32.SetCursorPos(x, y)


def mouse_button(button, down, nx=None, ny=None):
    pair = MOUSEEVENTF.get(button, MOUSEEVENTF["left"])
    if nx is not None and ny is not None:
        move_to(nx, ny)
    flags = pair[0] if down else pair[1]
    u32.mouse_event(flags, 0, 0, 0, 0)


def scroll(dy, dx=0, nx=None, ny=None):
    if nx is not None and ny is not None:
        move_to(nx, ny)
    if dy:
        u32.mouse_event(WHEEL, 0, 0, int(dy), 0)
    if dx:
        u32.mouse_event(HWHEEL, 0, 0, int(dx), 0)


def key_press(vk):
    vk = int(vk) & 0xFF
    u32.keybd_event(vk, 0, 0, 0)
    u32.keybd_event(vk, 0, KEYEVENTF_KEYUP, 0)


def hotkey(vks):
    vks = [int(v) & 0xFF for v in vks]
    for v in vks:
        u32.keybd_event(v, 0, 0, 0)
    for v in reversed(vks):
        u32.keybd_event(v, 0, KEYEVENTF_KEYUP, 0)


def type_text(text):
    """Ketik teks apa pun (unicode) via SendInput."""
    data = str(text).encode("utf-16-le")
    for i in range(0, len(data) - 1, 2):
        unit = int.from_bytes(data[i : i + 2], "little")
        for flags in (KEYEVENTF_UNICODE, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP):
            inp = INPUT(type=INPUT_KEYBOARD)
            inp.ki.wScan = unit
            inp.ki.dwFlags = flags
            u32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(INPUT))


# ---------- Capture thread ----------
def capture_loop():
    global SCREEN
    with mss.mss() as sct:
        last_meta = None
        while not STOP.is_set():
            if not VIEWERS.is_set():
                time.sleep(0.08)
                continue

            t0 = time.time()
            try:
                monitors = sct.monitors
                idx = int(S["monitor"])
                if idx < 1 or idx >= len(monitors):
                    idx = 1 if len(monitors) > 1 else 0
                mon = monitors[idx]
                SCREEN = {
                    "left": mon["left"],
                    "top": mon["top"],
                    "width": mon["width"],
                    "height": mon["height"],
                }

                shot = sct.grab(mon)
                img = Image.frombytes("RGB", shot.size, shot.bgra, "raw", "BGRX")

                scale = float(S["scale"])
                if scale < 0.999:
                    img = img.resize(
                        (max(1, int(img.width * scale)), max(1, int(img.height * scale))),
                        Image.BILINEAR,
                    )

                buf = io.BytesIO()
                img.save(buf, "JPEG", quality=int(S["quality"]), optimize=False)
                jpeg = buf.getvalue()

                meta = (
                    idx,
                    mon["width"],
                    mon["height"],
                    img.width,
                    img.height,
                    len(monitors) - 1,
                )
                if meta != last_meta:
                    emit(
                        KIND_META,
                        json.dumps(
                            {
                                "screen": SCREEN,
                                "frame": {"w": img.width, "h": img.height},
                                "monitors": max(0, len(monitors) - 1),
                                "current": idx,
                            }
                        ).encode("utf-8"),
                    )
                    last_meta = meta

                emit(KIND_FRAME, jpeg)
            except Exception as e:
                log("capture: %s" % e, is_error=True)
                time.sleep(0.4)

            delay = 1.0 / max(1, int(S["fps"]))
            elapsed = time.time() - t0
            if elapsed < delay:
                time.sleep(delay - elapsed)


# ---------- Command loop ----------
def handle(cmd):
    name = cmd.get("cmd")

    if name == "config":
        for k in ("fps", "quality", "scale", "monitor"):
            if k in cmd:
                try:
                    S[k] = type(S[k])(cmd[k])
                except Exception:
                    pass
        S["fps"] = max(1, min(20, int(S["fps"])))
        S["quality"] = max(20, min(90, int(S["quality"])))
        S["scale"] = max(0.25, min(1.0, float(S["scale"])))
        S["monitor"] = max(0, min(9, int(S["monitor"])))
        log("config fps=%s q=%s scale=%s mon=%s" % (S["fps"], S["quality"], S["scale"], S["monitor"]))

    elif name == "viewers":
        if int(cmd.get("n", 0)) > 0:
            VIEWERS.set()
        else:
            VIEWERS.clear()

    elif name == "move":
        move_to(cmd.get("x", 0), cmd.get("y", 0))

    elif name == "click":
        button = cmd.get("button", "left")
        nx, ny = cmd.get("x"), cmd.get("y")
        times = 2 if cmd.get("double") else 1
        for i in range(times):
            mouse_button(button, True, nx, ny)
            mouse_button(button, False, None, None)
            if times == 2:
                time.sleep(0.05)

    elif name == "down":
        mouse_button(cmd.get("button", "left"), True, cmd.get("x"), cmd.get("y"))

    elif name == "up":
        mouse_button(cmd.get("button", "left"), False, None, None)

    elif name == "scroll":
        scroll(cmd.get("dy", 0), cmd.get("dx", 0), cmd.get("x"), cmd.get("y"))

    elif name == "key":
        key_press(cmd.get("vk", 13))

    elif name == "hotkey":
        hotkey(cmd.get("vks", []))

    elif name == "text":
        type_text(cmd.get("text", ""))

    elif name == "lock":
        u32.LockWorkStation()

    elif name == "ping":
        emit(KIND_LOG, json.dumps({"pong": cmd.get("t")}).encode("utf-8"))

    elif name == "quit":
        VIEWERS.clear()
        STOP.set()


def main():
    t = threading.Thread(target=capture_loop, daemon=True)
    t.start()
    log("agent siap (fps=%s q=%s scale=%s)" % (S["fps"], S["quality"], S["scale"]))
    for raw in sys.stdin.buffer:
        line = raw.strip()
        if not line:
            continue
        try:
            handle(json.loads(line.decode("utf-8", "ignore")))
        except Exception as e:
            log("cmd error: %s" % e, is_error=True)
        if STOP.is_set():
            break
    STOP.set()
    VIEWERS.clear()


if __name__ == "__main__":
    main()