# Codex Computer Use for Niri

Nix package wrapper for background window launches and targeted input on the
[patched Niri desktop](https://github.com/lihaoze123/niri-computer-use).
Requires compositor support for background launches and window-directed input.
Tested with upstream revision `85848b122fd9db88e69a83316639d5fed9bc2e6b`
and Codex Desktop plugin `26.1209.41427-linux-native.9`.

## Integration

Use this repository as a non-flake input named `computer-use-patch` pinned to
a commit. The NixOS module from `computer-use` supplies the base desktop.

```nix
programs.codexComputerUse.package =
  import "${inputs.computer-use-patch}/background-launch.nix" {
    inherit pkgs;
    desktop = inputs.computer-use.packages.${pkgs.stdenv.hostPlatform.system}.codex-desktop;
  };
```

The build applies both patches with zero fuzz, installs the Niri session,
action scheduler and observation workers, sets the plugin suffix to
`.niri.2` and runs the Node tests. Recheck compatibility when upgrading
the upstream package.

## Behavior and tests

- Launches remove activation tokens. Input pauses when the target process
  has focus. Lost bindings require a fresh observation.
- Independent windows can run in parallel. Actions on each window stay ordered.
- Screenshots support a pixel region. AT-SPI observations support node limits
  and deltas. A successful text submission can precede the application
  processing the last characters. Check the resulting text before retrying.
- The optional live tests open disposable windows on a patched Niri session.
  Use a test desktop with GTK, AT-SPI and Kitty available. The terminal test
  assumes the Kitty path in `smoke.mjs`. Avoid switching focus during a run.

```sh
# Resolve the package paths in the NixOS checkout.
target="path:$PWD#nixosConfigurations.laptop.config.programs.codexComputerUse.package"
pkg=$(nix build --no-link --print-out-paths "$target")
probe=$(nix build --no-link --print-out-paths "$target.cuaProbe")
node="$pkg/opt/codex-desktop/resources/cua_node/bin/node"
# Run these commands from this patch checkout after resolving the paths above.
"$node" smoke.mjs ordinary "$pkg"
"$node" phase2-smoke.mjs phase2 "$pkg" "$probe"
"$node" phase2-smoke.mjs stress "$pkg" "$probe"
```
