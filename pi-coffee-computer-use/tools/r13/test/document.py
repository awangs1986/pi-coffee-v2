"""Independent AT-SPI application fixture. No input automation."""
import sys
from pathlib import Path
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk, GLib
root = Path(sys.argv[1])
w = Gtk.Window(title="Coffee Proof 13")
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=14)
w.add(box)
note = Gtk.Entry()
note.get_accessible().set_name("Note")
doc = root / "saved.txt"
if doc.is_file():
    note.set_text(doc.read_text())
box.add(note)
count = Gtk.Label(label="Idle")
def save(*args):
    doc.write_text(note.get_text())
    count.set_text("Written")
def finish(*args):
    (root / "done.txt").write_text(note.get_text())
    GLib.timeout_add(100, w.destroy)
for label, action in [("Write", save), ("Finish", finish)]:
    widget = Gtk.Button(label=label)
    widget.connect("clicked", action)
    box.add(widget)
box.add(count)
w.connect("destroy", lambda *_: Gtk.main_quit())
w.show_all()
GLib.timeout_add_seconds(50, w.destroy)
Gtk.main()
