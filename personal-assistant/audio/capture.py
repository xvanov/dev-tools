#!/usr/bin/env python3
"""Always-on dual-stream capture.

Records two streams separately and never mixes them:

    mic       what you said
    loopback  what came out of the speakers - everyone else on the call

Windows: WASAPI, the loopback is the default render endpoint's loopback.
Linux: PipeWire or PulseAudio (soundcard's pulse backend; pipewire-pulse
serves it), the loopback is the default sink's *monitor source*
(devices_linux.py). File naming, the pause file and the roll file are the
same contract on both.

That separation is the single most useful decision in the capture design. It
gives speaker attribution for free, with no diarization model and no
misattributed quotes, and it works whether or not the tenant ever allows Teams
transcripts, because nothing has to join the meeting.

Raw audio is written continuously and trimmed later by process.py rather than
gated live by a VAD. A VAD bug then costs a bloated file; live gating would cost
the first three seconds of every sentence, which is where people say the thing
that matters.

Controls, because always-on is only tolerable with an off switch that does not
depend on the rest of the system working:

    pa mic pause 30      writes the pause file; capture stops within a second
    pa mic on            removes it

The pause file stops *capture*, not merely transcription. A paused recorder
holds no device handle at all.

The worker's meeting gate writes the same pause file (with the marker
"meeting-gate") between meetings, and removes only that, so capture records
during calendar meetings and calls and holds no device the rest of the day.

The roll file (`audio.roll` beside it) is the worker's other lever: when
a meeting ends it touches the file, and both streams close their current file
within a second and carry on in a new one, so the meeting is transcribed and
debriefed in minutes instead of at the next slot boundary. Recording never
stops for it.
"""
from __future__ import annotations

import argparse
import datetime as dt
import os
import sys
import time
import warnings

warnings.filterwarnings("ignore")

import numpy as np
import soundcard as sc
import soundfile as sf

import naming
import paths

# soundcard warns on every dropped block ("data discontinuity in recording").
# On an always-on recorder that is a warning per few seconds, forever, and it
# says nothing actionable: a dropped block is a few milliseconds of audio, and
# the pass that reads these files measures silence rather than counting samples.
warnings.filterwarnings("ignore", category=sc.SoundcardRuntimeWarning)

SAMPLE_RATE = int(paths.setting("PA_AUDIO_SAMPLE_RATE", "16000"))
BLOCK = 4096
# Fifteen-minute files: a damaged file or a failed pass costs a quarter of an
# hour, not a meeting, and a transcript is ready minutes after you stop talking.
ROLL_MINUTES = int(paths.setting("PA_AUDIO_ROLL_MINUTES", "15"))


def log(msg: str) -> None:
    print(f"{dt.datetime.now().isoformat(timespec='seconds')} [capture] {msg}", flush=True)


def paused(pause_file: str) -> bool:
    """True while the pause file exists and its timestamp is in the future.

    An expired pause file is treated as "on" rather than deleted here: deleting
    it is `pa mic on`'s job, and a capture process that quietly re-armed itself
    by editing state would be exactly the wrong instinct in this module.
    """
    if not os.path.exists(pause_file):
        return False
    try:
        with open(pause_file, "r", encoding="utf-8") as fh:
            until = fh.read().strip()
        # Empty is `pa mic pause` with no end; "meeting-gate" is the worker's
        # meeting gate between meetings (src/audio/gate.ts).
        if not until or until == "meeting-gate":
            return True
        return dt.datetime.fromisoformat(until.replace("Z", "+00:00")) > dt.datetime.now(dt.timezone.utc)
    except (OSError, ValueError):
        # An unreadable pause file means someone asked for silence in a way we
        # cannot parse. Honour the request.
        return True


# The mic you talk into on a call is whichever one the call app opened, not
# the default recording device: Teams picks the headset while the default
# stays the laptop array, and a whole stand-up of your own words was recorded
# as silence that way. So the mic is chosen in this order:
#
#   1. the device another app is recording from right now (a WASAPI capture
#      session in the Active state on Windows, a PipeWire/PulseAudio recording
#      stream on Linux, that is not Python — not us, not voice-dictation): the
#      mic the call is really using, whatever its name
#   2. the first mic whose name matches PA_AUDIO_MIC (a headset, by default)
#   3. Windows' default recording device
#
# A Bluetooth headset's mic only exists while a call holds it open, so the
# choice is re-made every few seconds (MIC_RECHECK_SECONDS).
#
# These two, like every PA_AUDIO_* read here, come from the environment, else
# personal-assistant/.env or the repo's .env (paths.setting): the Linux units
# set them, the Windows scheduled tasks start capture with no settings at all.
MIC_PREFER = paths.setting("PA_AUDIO_MIC", r"headset|hands-free")
SPEAKER_PREFER = paths.setting("PA_AUDIO_SPEAKER", "")
MIC_RECHECK_SECONDS = 5
CALL_APPS = ("ms-teams", "teams", "zoom", "webex", "slack", "discord")
_last_active_speaker_id: str | None = None


def _active_capture_ids() -> list[str]:
    """Device ids that a non-Python process is recording from right now."""
    if sys.platform.startswith("linux"):
        import devices_linux

        return devices_linux.active_capture_ids()
    if sys.platform != "win32":
        return []
    try:
        sys.coinit_flags = 0  # COINIT_MULTITHREADED, as soundcard initialises COM
        import comtypes
        from comtypes import CLSCTX_ALL
        from pycaw.pycaw import AudioUtilities, IAudioSessionControl2, IAudioSessionManager2
    except ImportError:
        return []
    try:
        comtypes.CoInitializeEx(0)
    except OSError:
        pass  # already initialised on this thread
    ids = []
    endpoints = AudioUtilities.GetDeviceEnumerator().EnumAudioEndpoints(1, 1)  # eCapture, ACTIVE
    for i in range(endpoints.GetCount()):
        device = endpoints.Item(i)
        manager = device.Activate(IAudioSessionManager2._iid_, CLSCTX_ALL, None).QueryInterface(IAudioSessionManager2)
        sessions = manager.GetSessionEnumerator()
        for j in range(sessions.GetCount()):
            control = sessions.GetSession(j).QueryInterface(IAudioSessionControl2)
            if control.GetState() != 1:  # AudioSessionStateActive
                continue
            if _is_python(control.GetProcessId()):
                continue
            ids.append(device.GetId())
            break
    return ids


def _preferred_render_id() -> tuple[str | None, bool]:
    """(device_id, from_active_session) for the speaker a call uses on Windows.

    Windows keeps a separate Default Communications Device (role 2) from the
    default multimedia speaker (role 0, which soundcard's default_speaker()
    returns). Teams and Zoom play call audio to the communications device or
    the user's chosen speaker, leaving the multimedia default silent.
    """
    if sys.platform != "win32":
        return None, False
    try:
        sys.coinit_flags = 0
        import comtypes
        from comtypes import CLSCTX_ALL
        from pycaw.pycaw import AudioUtilities, IAudioSessionControl2, IAudioSessionManager2
    except ImportError:
        return None, False
    try:
        comtypes.CoInitializeEx(0)
    except OSError:
        pass
    enum = AudioUtilities.GetDeviceEnumerator()
    endpoints = enum.EnumAudioEndpoints(0, 1)  # eRender, ACTIVE
    call_active: list[str] = []
    other_active: list[str] = []
    call_registered: list[str] = []
    for i in range(endpoints.GetCount()):
        device = endpoints.Item(i)
        dev_id = device.GetId()
        manager = device.Activate(IAudioSessionManager2._iid_, CLSCTX_ALL, None).QueryInterface(IAudioSessionManager2)
        sessions = manager.GetSessionEnumerator()
        for j in range(sessions.GetCount()):
            control = sessions.GetSession(j).QueryInterface(IAudioSessionControl2)
            if _is_python(control.GetProcessId()):
                continue
            sid = (control.GetSessionIdentifier() or "").lower()
            is_call = any(app in sid for app in CALL_APPS)
            if control.GetState() == 1:  # AudioSessionStateActive
                if is_call:
                    call_active.append(dev_id)
                else:
                    other_active.append(dev_id)
            elif is_call:
                call_registered.append(dev_id)
    if call_active:
        return call_active[0], True
    if other_active:
        return other_active[0], True
    if _last_active_speaker_id:
        return _last_active_speaker_id, False
    try:
        comm = enum.GetDefaultAudioEndpoint(0, 2).GetId()  # eRender, eCommunications
        if comm:
            return comm, False
    except Exception:  # noqa: BLE001
        pass
    if call_registered:
        return call_registered[0], False
    return None, False


def _is_python(pid: int) -> bool:
    if pid in (0, os.getpid()):
        return True
    import ctypes

    k32 = ctypes.windll.kernel32
    handle = k32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return False
    try:
        buf = ctypes.create_unicode_buffer(1024)
        size = ctypes.c_ulong(len(buf))
        if not k32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)):
            return False
        return os.path.basename(buf.value).lower().startswith("python")
    finally:
        k32.CloseHandle(handle)


def preferred_mic():
    """The mic a call is using, else one matching PA_AUDIO_MIC, else the default."""
    import re

    mics = sc.all_microphones()
    try:
        in_use = set(_active_capture_ids())
    except Exception:  # noqa: BLE001 - COM can fail mid-device-change; fall through
        in_use = set()
    for mic in mics:
        if mic.id in in_use:
            return mic
    pattern = re.compile(MIC_PREFER, re.IGNORECASE)
    for mic in mics:
        if pattern.search(str(mic.name)):
            return mic
    return sc.default_microphone()


def preferred_speaker():
    """The speaker a call is playing to, else eCommunications, else default."""
    global _last_active_speaker_id
    import re

    speakers = sc.all_speakers()
    try:
        want_id, active = _preferred_render_id()
    except Exception:  # noqa: BLE001 - COM can fail mid-device-change; fall through
        want_id, active = None, False
    if want_id:
        for speaker in speakers:
            if speaker.id == want_id:
                if active:
                    _last_active_speaker_id = want_id
                return speaker
    if SPEAKER_PREFER:
        pattern = re.compile(SPEAKER_PREFER, re.IGNORECASE)
        for speaker in speakers:
            if pattern.search(str(speaker.name)):
                return speaker
    return sc.default_speaker()


def recorder_for(stream: str):
    """Opens the device and returns (recorder_context, device_name).

    Loopback follows the speaker the call is using (preferred_speaker), so a
    dock speaker or headset chosen by Teams or Windows' Default Communications
    Device is recorded instead of a silent multimedia default. The mic follows
    preferred_mic. The name is returned so the caller can notice a change and
    reopen.
    """
    if stream == "loopback":
        speaker = preferred_speaker()
        device = _loopback_of(speaker)
        return device, speaker.name
    device = preferred_mic()
    return device, device.name


def _loopback_of(speaker):
    """What `speaker` plays, as a recordable device.

    Windows: soundcard exposes the render endpoint itself as a loopback mic
    with the speaker's name. Linux: the sink's monitor source, matched by id —
    never by name, because "Monitor of Built-in Audio" also contains the
    built-in *mic*'s name, and a fuzzy match can pick the mic.
    """
    if sys.platform.startswith("linux"):
        import devices_linux

        want = devices_linux.monitor_of(str(speaker.id))
        for mic in sc.all_microphones(include_loopback=True):
            if str(mic.id) == want:
                return mic
        raise RuntimeError(f"no monitor source for the default sink ({speaker.name})")
    return sc.get_microphone(id=str(speaker.name), include_loopback=True)


def slot_path(spool: str, stream: str, slot: dt.datetime, now: dt.datetime) -> str:
    """A new, unused file for audio starting `now` (naming.py says why)."""
    directory = os.path.join(spool, stream)
    os.makedirs(directory, exist_ok=True)
    return naming.unused_path(directory, naming.stem_for(slot, now))


def slot_start(now: dt.datetime) -> dt.datetime:
    """Rounds down to the roll boundary so both streams land in aligned files."""
    minutes = (now.minute // ROLL_MINUTES) * ROLL_MINUTES if ROLL_MINUTES < 60 else 0
    return now.replace(minute=minutes, second=0, microsecond=0)


def finish(path: str) -> None:
    """Marks a rolled file complete. process.py only touches files with this."""
    if os.path.exists(path):
        with open(path + ".done", "w", encoding="utf-8") as fh:
            fh.write(dt.datetime.now(dt.timezone.utc).isoformat())


def run(stream: str, spool: str, pause_file: str, roll_file: str) -> int:
    log(f"stream={stream} spool={spool} rate={SAMPLE_RATE} roll={ROLL_MINUTES}m")
    current_slot: dt.datetime | None = None
    current_path: str | None = None
    writer: sf.SoundFile | None = None
    device_name: str | None = None
    opened_at = 0.0
    mic_checked = 0.0

    def close_writer():
        nonlocal writer, current_path, current_slot
        if writer is not None:
            writer.close()
            writer = None
        if current_path:
            finish(current_path)
        current_path = None
        current_slot = None

    while True:
        if paused(pause_file):
            if writer is not None:
                log("paused — releasing the device")
                close_writer()
            global _last_active_speaker_id
            _last_active_speaker_id = None
            time.sleep(1.0)
            continue

        try:
            device, name = recorder_for(stream)
            if device_name is not None and name != device_name:
                log(f"output device changed: {device_name} -> {name}")
                close_writer()
            device_name = name

            with device.recorder(samplerate=SAMPLE_RATE, channels=1, blocksize=BLOCK) as rec:
                log(f"recording from {name}")
                while not paused(pause_file):
                    data = rec.record(numframes=SAMPLE_RATE)  # one second
                    now = dt.datetime.now()
                    slot = slot_start(now)
                    # An early roll: the worker touches the roll file when a
                    # meeting ends, so the audio so far is finished — and
                    # transcribed — now rather than at the next slot boundary.
                    # Recording does not pause: the next second goes to a new
                    # file, exactly as it does at a boundary.
                    early = writer is not None and naming.roll_requested(roll_file, opened_at)

                    if slot != current_slot or early:
                        close_writer()
                        current_slot = slot
                        current_path = slot_path(spool, stream, slot, now)
                        opened_at = time.time()
                        writer = sf.SoundFile(
                            current_path, mode="w", samplerate=SAMPLE_RATE,
                            channels=1, subtype="PCM_16",
                        )
                        log(f"rolled to {os.path.basename(current_path)}{' (roll requested)' if early else ''}")

                    mono = np.asarray(data, dtype="float32").reshape(-1)
                    writer.write(mono)
                    writer.flush()

                    # A headphone or dock switch mid-call changes the active
                    # speaker or mic without raising on the open stream.
                    if time.time() - mic_checked >= MIC_RECHECK_SECONDS:
                        mic_checked = time.time()
                        try:
                            want = preferred_speaker() if stream == "loopback" else preferred_mic()
                            if str(want.name) != device_name:
                                break
                        except Exception:  # noqa: BLE001 - device enumeration is flaky mid-switch
                            pass

        except KeyboardInterrupt:
            close_writer()
            log("stopped")
            return 0
        except Exception as exc:  # noqa: BLE001 - any device error should retry, not exit
            log(f"device error: {exc!r} — retrying in 5s")
            close_writer()
            device_name = None
            time.sleep(5.0)


def main() -> int:
    parser = argparse.ArgumentParser(description="Always-on audio capture (one process per stream)")
    parser.add_argument("--stream", choices=["mic", "loopback"], required=True)
    parser.add_argument("--spool", default=paths.setting("PA_AUDIO_DIR"))
    parser.add_argument("--pause-file", default=paths.setting("PA_AUDIO_PAUSE_FILE"))
    parser.add_argument("--roll-file", default=paths.setting("PA_AUDIO_ROLL_FILE"))
    args = parser.parse_args()

    spool = args.spool or paths.default_spool()
    pause_file = args.pause_file or os.path.join(os.path.dirname(spool), "audio.paused")
    roll_file = args.roll_file or os.path.join(os.path.dirname(spool), "audio.roll")
    os.makedirs(spool, exist_ok=True)
    return run(args.stream, spool, pause_file, roll_file)


if __name__ == "__main__":
    sys.exit(main())
