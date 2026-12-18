#!/usr/bin/env bash
# The dock scans XDG application dirs with an inline Python helper. Desktop
# files are user-writable, so the helper must bound reads and output: the
# process timeout alone does not stop a helper that emits gigabytes first.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Extract the shipped Python from diskDesktopScanCommand() so this test covers
# the exact string users run rather than a copy that can drift.
node - "$root/DockPanelBase.qml" "$work/scanner.py" <<'EOF'
const fs = require('fs');
const [qmlPath, outPath] = process.argv.slice(2);
const src = fs.readFileSync(qmlPath, 'utf8');
const match = src.match(/function diskDesktopScanCommand\(\) \{[\s\S]*?var py = \[([\s\S]*?)\]\.join\("\\n"\)/);
if (!match) throw new Error('diskDesktopScanCommand python not found');
const lines = match[1].split('\n').map(line => line.trim()).filter(Boolean)
  .map(line => eval(line.replace(/,$/, '')));
fs.writeFileSync(outPath, lines.join('\n'));
EOF

app="$work/home/.local/share/applications"
extra="$work/data/applications"
mkdir -p "$app" "$extra"

cat > "$app/normal.desktop" <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=Normal App
Icon=normal
StartupWMClass=NormalClass
DESKTOP

# Oversized entries must be skipped instead of being read into the shell.
{ printf '[Desktop Entry]\nType=Application\nName=Huge\n'; head -c 1048576 /dev/zero | tr '\0' x; } > "$app/huge.desktop"

# Fields are truncated even when the file itself stays under the size cap.
{ printf '[Desktop Entry]\nType=Application\nName='; head -c 4096 /dev/zero | tr '\0' y; printf '\n'; } > "$app/bigfield.desktop"

# A FIFO must not block the scan.
mkfifo "$app/fifo.desktop"

# Same id in a later XDG dir must not override the earlier one.
printf '[Desktop Entry]\nType=Application\nName=Shadowed\n' > "$extra/normal.desktop"
printf '[Desktop Entry]\nType=Application\nName=Extra\n' > "$extra/extra.desktop"

# Enough large entries to prove the serialized output cap binds before the
# entry count cap does.
python3 - "$extra" <<'PY'
import os, sys
app = sys.argv[1]
field = 'z' * 512
for i in range(800):
    with open(os.path.join(app, 'many-%04d.desktop' % i), 'w', encoding='utf-8') as f:
        f.write('[Desktop Entry]\nType=Application\nName=%s\nIcon=%s\nStartupWMClass=%s\n'
                % (field, field, field))
PY

HOME="$work/home" XDG_DATA_DIRS="$work/data" python3 "$work/scanner.py" > "$work/out.json"

python3 - "$work/out.json" <<'PY'
import json, sys
raw = open(sys.argv[1], 'rb').read()
assert len(raw) <= 1048576, 'scan output is not capped: %d bytes' % len(raw)
entries = {e['id']: e for e in json.loads(raw)}
assert entries['normal']['name'] == 'Normal App', 'XDG precedence regressed'
assert 'huge' not in entries, 'oversized entry was scanned'
assert 'fifo' not in entries, 'non-regular entry was scanned'
assert len(entries['bigfield']['name']) == 512, 'field was not truncated'
assert entries['extra']['name'] == 'Extra', 'later XDG dir entry missing'
assert len(entries) <= 1024, 'entry count is not capped: %d' % len(entries)
PY

echo "desktop scan tests passed"
