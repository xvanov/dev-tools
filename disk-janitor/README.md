# disk-janitor

Safe, automatic reclamation of **rebuildable** disk space — package-manager
caches, unused Docker images and build cache, and aged temp/cache files — on a
schedule. Windows, Ubuntu and Debian.

It is deliberately conservative. It will never delete your data:

- Only ever deletes **files inside explicitly whitelisted directories**.
- Every target must resolve to a path under `$HOME` or the OS temp dir **and**
  must not be a user-data folder (`Downloads`, `Documents`, `Desktop`,
  `OneDrive`, `.ssh`, repos, …). A target that violates this is skipped with a
  warning — the config cannot be pointed at your home or a drive root.
- Deletes files only once they are older than a per-target age threshold.
- `--dry-run` reports exactly what would be freed and deletes nothing.
- Package caches (pip / uv / npm / yarn / pnpm) are purged via each tool's own
  `cache` command, and only if that tool is installed.
- Docker is pruned with Docker's own commands, only if `docker` is installed,
  and never touches named volumes or stopped containers (see below).

Stdlib-only Python 3.9+ — nothing to `pip install`.

## What it cleans by default

| Default target | Age | OS |
|----------------|-----|----|
| pip / uv / npm / yarn / pnpm caches | n/a (native purge) | all |
| `%LOCALAPPDATA%\Temp`, `%TEMP%` | 7d | Windows |
| `%LOCALAPPDATA%\CrashDumps` | 3d | Windows |
| `%LOCALAPPDATA%\NuGet\v3-cache`, `pip\cache` | 14d | Windows |
| Docker images no container (running or stopped) uses | 7d | all |
| Docker build cache unused for 7 days, then anything over 60 GB (least recently used first) | 7d / cap | all |
| Docker anonymous volumes no container uses | n/a | all |
| `~/.cache/pip`, `~/.cache/uv` | 14d | Linux |
| `~/.cache/pypoetry/artifacts`, `~/.cache/pypoetry/cache` (never `virtualenvs`) | 30d | Linux |
| `~/.cache/thumbnails` | 7d | Linux |
| `/tmp` (regular files only, never sockets) | 3d | Linux |
| `~/.local/share/Trash/*` | 30d | Linux |

Tune everything (paths, ages, thresholds) via a JSON config at `~/.disk-janitor/config.json` (or
`--config <file>`): its keys override `DEFAULT_CONFIG` in `disk_janitor.py`. The override is
top-level, so an `age_targets` or `package_caches` you set replaces the whole default list. `--log
<file>` moves the log (default `~/.disk-janitor/janitor.log`).

## Run it manually

Before the first real run, do a `--dry-run` to see what would be freed.

```bash
python disk_janitor.py --dry-run   # see what it would free, delete nothing
python disk_janitor.py             # actually clean
```

Every run logs to `~/.disk-janitor/janitor.log`.

When free space is below `min_free_percent` after cleanup, the run also logs
**where the space is**: the most specific directories holding ≥ `report_min_gb`
(default 5 GB), read-only, capped at `report_max_seconds`. The janitor
deliberately never cleans repos or user data, so on a full disk this report is
usually the actual answer. Force it any time with `--space-report`.

## Install as a scheduled job

### Windows (Scheduled Task, hidden, daily + at logon)

```powershell
cd disk-janitor
Set-ExecutionPolicy -Scope Process Bypass
.\windows\install.ps1                 # active cleanup, daily 03:00
.\windows\install.ps1 -DryRun         # report-only task
.\windows\install.ps1 -Time 12:00     # custom time
.\windows\install.ps1 -Uninstall
```

### Ubuntu / Debian (systemd user timer, daily + on boot)

```bash
cd disk-janitor
./linux/install.sh                    # active cleanup
./linux/install.sh --dry-run          # report-only
./linux/install.sh --uninstall
systemctl --user list-timers disk-janitor.timer   # when it next runs
journalctl --user -u disk-janitor.service         # what it did
```

The Linux timer runs even while you're logged out once `loginctl enable-linger`
is set (the installer attempts this).

## Design notes

- **Two-layer safety.** The config lists *what* to clean; `is_safe_target()`
  independently vetoes anything outside `$HOME`/temp, any user-data dir, and any
  path shallower than three components — except an OS-named temp root itself
  (`TEMP=C:\Temp`), which is trusted by definition. Both must agree before a
  file is touched.
- **Symlinks and junctions are never followed.** The vetted base is the only
  thing `is_safe_target()` sees; a link inside it can point anywhere. A
  junction in `C:\Temp` to a repo's `node_modules` once let the age sweep
  delete every file there older than seven days (`os.walk` descends junctions
  on Windows).
- **Package-cache commands run with `cwd=$HOME`** — the scheduled task starts
  in `System32`, where `pnpm store prune` fails with EPERM.
- **Named volumes and stopped containers are never pruned.** No `docker volume prune --all` (named
  volumes hold databases) and no `docker container prune`: a stopped dev
  database may keep its data in an anonymous volume, and removing the
  container would let the volume prune delete it. Stopped containers cost
  megabytes.
- **The build cache needs a size cap.** Projects that rebuild daily never age
  out of a 7-day window; on one machine the cache reached 233 GB, every entry
  used in the last week. `--max-used-space 60GB` evicts least recently used.
- **The Linux installer uses `/usr/bin/python3`**, not the first `python3` on
  PATH, which may sit in a project venv that is later deleted.
- **Only regular files are ever deleted.** Sockets, FIFOs and devices are
  skipped: a months-old tmux or X11 socket in `/tmp` can still be a live
  session.
- **Locked / in-use files are left alone** — per-file `OSError` is swallowed, so
  a running build or mounted image never breaks a sweep.
- **Idempotent** installers — re-run any time; the task/timer is overwritten.
- Starts in report-only? Install with `-DryRun` / `--dry-run`, read the log for
  a few days, then re-install without the flag.
