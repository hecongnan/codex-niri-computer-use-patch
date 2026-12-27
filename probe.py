"""Disposable GTK input receiver. Writes only verification flags and lengths."""
import gi
import sys
import json
from pathlib import Path

gi.require_version('Gtk', '3.0')
from gi.repository import Gtk, GLib

app_id, label, directory = sys.argv[1:]
root = Path(directory)
GLib.set_prgname(app_id)
GLib.set_application_name(app_id)
window = Gtk.Window(title=app_id)
window.set_default_size(640, 420)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
box.set_border_width(16)
window.add(box)
entry = Gtk.Entry()
entry.get_accessible().set_name('Input ' + label)
box.pack_start(entry, False, False, 0)
for i in range(12):
    box.pack_start(Gtk.Label(label=f'Probe {label} row {i}'), False, False, 0)

def changed(widget):
    text = widget.get_text()
    expected = (root / ('expected-' + label)).read_text()
    f = root / ('result-' + label)
    tmp = f.with_suffix('.tmp')
    tmp.write_text(json.dumps(dict(length=len(text), exact=text == expected,
                                   prefix=expected.startswith(text))))
    tmp.replace(f)

def poll():
    if (root / 'stop').exists():
        Gtk.main_quit()
        return False
    return True

entry.connect('changed', changed)
entry.grab_focus()
window.connect('destroy', Gtk.main_quit)
window.show_all()
GLib.timeout_add(50, poll)
GLib.timeout_add_seconds(75, Gtk.main_quit)
Gtk.main()
