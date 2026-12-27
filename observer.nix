{ pkgs, probe ? false }:
let
  python = pkgs.python3.withPackages (ps: [ ps.pygobject3 ps.pillow ]);
  gi = pkgs.lib.makeSearchPath "lib/girepository-1.0" (with pkgs; [
    at-spi2-core glib.out gobject-introspection.unwrapped
  ] ++ lib.optionals probe [ gtk3 pango.out cairo gdk-pixbuf harfbuzz ]);
in pkgs.writeShellScript "cua-observer" ''
  export GI_TYPELIB_PATH="${gi}"
  exec ${python}/bin/python3 -I ${if probe then "" else "${./observe.py}"} "$@"
''
