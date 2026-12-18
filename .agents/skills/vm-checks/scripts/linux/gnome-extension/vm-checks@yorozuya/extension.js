// vm-checks の撮影の VM (vm.sh stage) で、窓の位置と大きさを D-Bus (org.yorozuya.VmChecks.Windows) で返す。
// ADR: GNOME の窓の位置は、Wayland のアプリにも AT-SPI にも見えず、Shell の Introspect は位置を返さず呼べる相手も限られるので、
// Shell の中から読む。窓だけの画像は、ホストが QMP の screendump をこの枠で切り抜いて作る (vm.sh screenshot --window)
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const IFACE = `<node>
  <interface name="org.yorozuya.VmChecks">
    <method name="Windows"><arg type="s" direction="out" name="json"/></method>
  </interface>
</node>`;

export default class VmChecksExtension extends Extension {
    enable() {
        this._object = Gio.DBusExportedObject.wrapJSObject(IFACE, this);
        this._object.export(Gio.DBus.session, '/org/yorozuya/VmChecks');
        this._name = Gio.bus_own_name_on_connection(Gio.DBus.session, 'org.yorozuya.VmChecks', Gio.BusNameOwnerFlags.NONE, null, null);
    }

    disable() {
        if (this._name) Gio.bus_unown_name(this._name);
        this._object?.unexport();
        this._name = 0;
        this._object = null;
    }

    // 重なりの下から上の順。座標は stage のもの (ホストは画像の幅と stage の幅の比で倍率を出す)
    Windows() {
        const focus = global.display.focus_window;
        const workspace = global.workspace_manager.get_active_workspace();
        const windows = global.get_window_actors()
            .map(actor => actor.meta_window)
            .filter(w => w && w.get_window_type() !== Meta.WindowType.DESKTOP)
            .map(w => {
                const r = w.get_frame_rect();
                return {
                    title: w.get_title() ?? '',
                    wmClass: w.get_wm_class() ?? '',
                    appId: w.get_gtk_application_id() ?? w.get_sandboxed_app_id?.() ?? '',
                    pid: w.get_pid(),
                    type: w.get_window_type(),
                    focus: w === focus,
                    minimized: w.minimized,
                    onActiveWorkspace: w.located_on_workspace(workspace),
                    frame: [r.x, r.y, r.width, r.height],
                };
            });
        return JSON.stringify({stage: [global.stage.width, global.stage.height], windows});
    }
}
