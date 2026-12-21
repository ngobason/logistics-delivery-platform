#!/bin/sh
set -eu

cert_name=logistics-delivery-platform.eastasia.cloudapp.azure.com

fail() {
    printf '%s\n' "$1" >&2
    exit 1
}

protected_receipt() {
    [ -f "$1" ] && [ ! -L "$1" ] &&
        [ "$(/usr/bin/stat -c '%u:%g:%a:%h' -- "$1")" = 0:0:600:1 ]
}

verify_renewal() (
    [ "$(/usr/bin/id -u)" = 0 ] || fail 'Run the renewal gate as root.'
    hook=/etc/letsencrypt/renewal-hooks/deploy/logistics-reload-nginx
    [ -f "$hook" ] && [ ! -L "$hook" ] &&
        [ "$(/usr/bin/stat -c '%u:%g:%a' -- "$hook")" = 0:0:755 ] ||
        fail 'Install the deploy hook as a root-owned executable before verification.'
    umask 077
    proof_dir=$(/usr/bin/mktemp -d /run/logistics-d25-renewal.XXXXXXXX)
    trap 'rm -f -- "$proof_dir/receipt" "$proof_dir/certbot.log"; rmdir -- "$proof_dir"' 0

    LOGISTICS_D25_PROOF_DIR="$proof_dir" /usr/bin/certbot renew \
        --cert-name "$cert_name" --non-interactive --dry-run --run-deploy-hooks \
        >"$proof_dir/certbot.log" 2>&1 || fail 'Certbot renewal dry-run failed.'

    receipt="$proof_dir/receipt"
    protected_receipt "$receipt" || fail 'No protected deploy-hook receipt for this run.'
    printf '%s\n' started nginx-test-ok nginx-reload-confirmed tls-peer-ok | /usr/bin/cmp -s - "$receipt" ||
        fail 'Deploy-hook validation or reload did not complete exactly once.'
    printf '%s\n' D25_RENEWAL_HOOK_VERIFIED
)

case "$#:${1:-}" in
    1:--verify) verify_renewal; exit ;;
    0:) ;;
    *) fail 'Usage: logistics-reload-nginx [--verify]' ;;
esac

receipt=''
if [ -n "${LOGISTICS_D25_PROOF_DIR:-}" ]; then
    dir=$LOGISTICS_D25_PROOF_DIR
    case "$dir" in
        /run/logistics-d25-renewal.*) ;;
        *) fail 'Invalid deploy-hook proof directory.' ;;
    esac
    case "${dir#/run/logistics-d25-renewal.}" in
        ''|*[!A-Za-z0-9]*) fail 'Invalid deploy-hook proof directory.' ;;
    esac
    [ -d "$dir" ] && [ ! -L "$dir" ] &&
        [ "$(/usr/bin/stat -c '%u:%g:%a' -- "$dir")" = 0:0:700 ] ||
        fail 'Deploy-hook proof directory must be root-only.'
    receipt="$dir/receipt"
    if [ -e "$receipt" ] || [ -L "$receipt" ]; then
        protected_receipt "$receipt" || fail 'Unsafe deploy-hook receipt.'
    fi
    umask 077
    printf '%s\n' started >> "$receipt"
fi

lineage="/etc/letsencrypt/live/$cert_name"
[ "${RENEWED_LINEAGE:-}" = "$lineage" ] || fail 'Unexpected certificate lineage.'
/usr/sbin/nginx -t
if [ -n "$receipt" ]; then printf '%s\n' nginx-test-ok >> "$receipt"; fi

/usr/bin/python3 -I - "$cert_name" "$lineage" <<'PY'
from pathlib import Path
import os
import re
import socket
import ssl
import stat
import subprocess
import sys
import time

hostname, lineage = sys.argv[1:]
proc = Path('/proc')
pidfile = Path('/run/nginx.pid')
logfile = Path('/var/log/nginx/logistics-reload/master.log')


def process(pid):
    try:
        path = proc / str(pid)
        fields = (path / 'stat').read_text().rsplit(')', 1)[1].split()
        title = (path / 'cmdline').read_bytes().split(b'\0', 1)[0].rstrip()
        return int(fields[1]), int(fields[19]), title  # parent, start ticks, title
    except (FileNotFoundError, ProcessLookupError):
        return None


def active_workers(master):
    active = {}
    for entry in proc.iterdir():
        if entry.name.isdecimal():
            pid = int(entry.name)
            child = process(pid)
            if child and child[0] == master and child[2] == b'nginx: worker process':
                active[pid] = child[1]
    return active


def main_pid():
    result = subprocess.check_output(
        ['/usr/bin/systemctl', 'show', '--property=MainPID', '--value', 'nginx.service'], timeout=3)
    return int(result)


def confirm_reload():
    master = main_pid()
    original = process(master)
    if not original or not original[2].startswith(b'nginx: master process '):
        raise ValueError('No running Nginx master')

    def same_master():
        if int(pidfile.read_text()) != master or process(master) != original:
            raise ValueError('Nginx master changed during reload')

    same_master()
    old = active_workers(master)
    if not old:
        raise ValueError('No baseline Nginx workers')

    leaf = ssl.PEM_cert_to_DER_cert((Path(lineage) / 'cert.pem').read_text().strip())
    context = ssl.create_default_context()
    directory = logfile.parent.lstat()
    if (not stat.S_ISDIR(directory.st_mode) or directory.st_uid != 0
            or stat.S_IMODE(directory.st_mode) != 0o700):
        raise ValueError('Nginx master log directory must be root-only')
    with os.fdopen(os.open(logfile, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as log:
        info = os.fstat(log.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_mode & 0o022:
            raise ValueError('Unsafe Nginx master log')
        offset = log.seek(0, os.SEEK_END)
        prefix = rb'^\d{4}/\d{2}/\d{2} \d{2}:\d{2}:\d{2} \[(\w+)\] ' + str(master).encode() + rb'#\d+: (.*)$'
        master_line = re.compile(prefix)
        reconfiguring = starting = False
        spawned = set()
        pending = b''

        def observe_log():
            nonlocal reconfiguring, starting, pending
            current = logfile.lstat()
            if ((current.st_dev, current.st_ino) != (info.st_dev, info.st_ino)
                    or current.st_size < log.tell() or current.st_size - offset > 1024 * 1024):
                raise ValueError('Nginx master log changed during reload')
            lines = (pending + log.read(current.st_size - log.tell())).split(b'\n')
            pending = lines.pop()
            for line in lines:
                record = master_line.fullmatch(line)
                if not record:
                    continue
                level, message = record.groups()
                if level in (b'emerg', b'alert', b'crit', b'error'):
                    raise ValueError('Nginx master reported a reload error')
                if level == b'notice' and message == b'reconfiguring':
                    if reconfiguring:
                        raise ValueError('Concurrent Nginx reconfiguration')
                    reconfiguring = True
                if level == b'notice' and message == b'start worker processes':
                    if not reconfiguring or starting:
                        raise ValueError('Unexpected Nginx worker generation')
                    starting = True
                worker = re.fullmatch(rb'start worker process ([1-9][0-9]*)', message)
                if level == b'notice' and starting and worker:
                    pid = int(worker[1])
                    if pid in spawned or len(spawned) >= len(old):
                        raise ValueError('Unexpected Nginx worker respawn')
                    spawned.add(pid)

        def new_generation():
            same_master()
            observe_log()
            active = active_workers(master)
            return (starting and len(active) == len(old) and active.keys() == spawned
                    and all(old.get(pid) != ticks for pid, ticks in active.items()))

        deadline = time.monotonic() + 15
        subprocess.run(['/usr/bin/systemctl', 'reload', 'nginx'], check=True, timeout=5)
        while time.monotonic() < deadline:
            if new_generation():
                # All serving workers have turned over. An old worker may still be draining SSE.
                with socket.create_connection(('127.0.0.1', 443), timeout=2) as tcp:
                    with context.wrap_socket(tcp, server_hostname=hostname) as tls:
                        if tls.getpeercert(binary_form=True) != leaf:
                            raise ValueError('Nginx served an unexpected TLS leaf certificate')
                if main_pid() != master or not new_generation():
                    raise ValueError('Nginx generation changed during TLS verification')
                if time.monotonic() < deadline:
                    return
            time.sleep(0.1)
        raise ValueError('Timed out confirming the Nginx worker generation')


try:
    confirm_reload()
except (OSError, ValueError, subprocess.SubprocessError) as error:
    sys.exit(f'Nginx reload verification failed: {error}')
PY

if [ -n "$receipt" ]; then
    printf '%s\n' nginx-reload-confirmed tls-peer-ok >> "$receipt"
fi
