{ pkgs, desktop }:
let
  observer = import ./observer.nix { inherit pkgs; };
in pkgs.runCommandLocal "${desktop.name}-niri-phase2" {
  inherit (desktop) meta version;
  passthru = desktop.passthru // {
    cuaProbe = import ./observer.nix { inherit pkgs; probe = true; };
  };
  nativeBuildInputs = [ pkgs.patch ];
} ''
  cp -a --reflink=auto ${desktop} "$out"
  chmod u+w "$out/bin/codex-desktop" "$out/share/applications/codex-desktop.desktop"
  substituteInPlace "$out/bin/codex-desktop" "$out/share/applications/codex-desktop.desktop" \
    --replace-fail '${desktop}/' "$out/"
  cd "$out/opt/codex-desktop/.codex-linux/features/computer-use-linux"
  chmod u+w . host-service.mjs
  patch -p1 --fuzz=0 < ${./host.patch}
  ${pkgs.nodejs}/bin/node --check host-service.mjs
  cd "$out/opt/codex-desktop/resources/plugins/openai-bundled/plugins/unified-computer-use/scripts"
  chmod u+w . native-backend-service.mjs native-client.mjs native-protocol.mjs
  patch -p1 --fuzz=0 < ${./background-launch.patch}
  install -m644 ${./niri-session.mjs} niri-session.mjs
  install -m644 ${./niri-actions.mjs} niri-actions.mjs
  install -m644 ${./schedule.mjs} schedule.mjs
  install -m644 ${./observe.mjs} observe.mjs
  substituteInPlace observe.mjs --replace-fail '@observer@' '${observer}'
  chmod u+w ../.codex-plugin/plugin.json
  substituteInPlace ../.codex-plugin/plugin.json --replace-fail '26.1209.41427-linux-native.9' '26.1209.41427-linux-native.9.niri.2'
  ${pkgs.nodejs}/bin/node --check native-client.mjs
  cp ${./background-launch.test.mjs} ./background-launch.test.mjs
  ${pkgs.nodejs}/bin/node --test background-launch.test.mjs
  rm background-launch.test.mjs
''
