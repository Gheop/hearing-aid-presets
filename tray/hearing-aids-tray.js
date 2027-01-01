// Hearing aids tray: the controls of the GNOME extension for other desktops,
// as a StatusNotifierItem (Sway, XFCE, KDE Plasma...) and a popup.
// The hearing aid side is shared with the extension, see hearingAids.js.
// Run with: gjs -m hearing-aids-tray.js

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gdk from 'gi://Gdk?version=3.0';
import Gtk from 'gi://Gtk?version=3.0';
import Gettext from 'gettext';
import System from 'system';
import { HearingAidManager, VCS_MAX, setGettext, startRepair } from '../extension/hearingAids.js';

// Optional: places the popup next to the bar on Wayland desktops that allow it.
let LayerShell = null;
try {
    LayerShell = (await import('gi://GtkLayerShell?version=0.1')).default;
} catch {
    // Without it the popup is an ordinary window.
}

const APP_ID = 'hearing-aids-tray';
const DOMAIN = 'hearing-aid-presets';
const ROOT = GLib.build_filenamev([
    GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]), '..']);
const POSITIONS = ['top-right', 'top-left', 'bottom-right', 'bottom-left'];
const USAGE = `Usage: hearing-aids-tray [--position ${POSITIONS.join('|')}] [--icon-color '#ffffff']`;

Gettext.bindtextdomain(DOMAIN, GLib.build_filenamev([ROOT, 'locale']));
const _ = Gettext.domain(DOMAIN).gettext;

const WATCHER = 'org.kde.StatusNotifierWatcher';
const ITEM_XML = `<node><interface name="org.kde.StatusNotifierItem">
<property name="Category" type="s" access="read"/>
<property name="Id" type="s" access="read"/>
<property name="Title" type="s" access="read"/>
<property name="Status" type="s" access="read"/>
<property name="WindowId" type="i" access="read"/>
<property name="IconName" type="s" access="read"/>
<property name="IconThemePath" type="s" access="read"/>
<property name="ItemIsMenu" type="b" access="read"/>
<property name="ToolTip" type="(sa(iiay)ss)" access="read"/>
<method name="Activate"><arg type="i" direction="in"/><arg type="i" direction="in"/></method>
<method name="SecondaryActivate"><arg type="i" direction="in"/><arg type="i" direction="in"/></method>
<method name="ContextMenu"><arg type="i" direction="in"/><arg type="i" direction="in"/></method>
<method name="Scroll"><arg type="i" direction="in"/><arg type="s" direction="in"/></method>
<signal name="NewIcon"/>
<signal name="NewToolTip"/>
</interface></node>`;

// The icon in the bar. It offers no menu, so bars send us both clicks.
class TrayIcon {
    constructor(color, onClick) {
        this._onClick = onClick;
        this._state = 'off';
        this._tooltip = '';

        // Bars do not recolour icons, so write one file per state.
        this.IconThemePath = GLib.build_filenamev([GLib.get_user_runtime_dir(), APP_ID]);
        GLib.mkdir_with_parents(this.IconThemePath, 0o700);
        const source = GLib.build_filenamev([ROOT, 'extension', 'icons', 'hearing-aid-symbolic.svg']);
        const svg = new TextDecoder().decode(GLib.file_get_contents(source)[1])
            .replace(/fill="#[0-9a-f]+"/, `fill="${color}"`);
        const badge = '<circle cx="13" cy="13" r="2.8" fill="#f5a524"/></svg>';
        for (const [state, content] of [
            ['on', svg],
            ['off', svg.replace('<path ', '<path opacity="0.4" ')],
            ['warn', svg.replace('</svg>', badge)],
        ])
            GLib.file_set_contents(`${this.IconThemePath}/${APP_ID}-${state}.svg`, content);

        this.Category = 'Hardware';
        this.Id = APP_ID;
        this.Title = _('Hearing aids');
        this.Status = 'Active';
        this.WindowId = 0;
        this.ItemIsMenu = false;
        this._exported = Gio.DBusExportedObject.wrapJSObject(ITEM_XML, this);
        this._exported.export(Gio.DBus.session, '/StatusNotifierItem');
        // Also called again each time the bar restarts.
        Gio.bus_watch_name(Gio.BusType.SESSION, WATCHER, Gio.BusNameWatcherFlags.NONE,
            bus => bus.call(WATCHER, '/StatusNotifierWatcher', WATCHER, 'RegisterStatusNotifierItem',
                new GLib.Variant('(s)', [bus.get_unique_name()]), null,
                Gio.DBusCallFlags.NONE, -1, null, null),
            null);
    }

    get IconName() {
        return `${APP_ID}-${this._state}`;
    }

    get ToolTip() {
        return ['', [], this.Title, GLib.markup_escape_text(this._tooltip, -1)];
    }

    Activate() {
        this._onClick();
    }

    ContextMenu() {
        this._onClick();
    }

    SecondaryActivate() {}

    Scroll() {}

    update(state, tooltip) {
        if (state !== this._state) {
            this._state = state;
            this._exported.emit_signal('NewIcon', null);
        }
        if (tooltip !== this._tooltip) {
            this._tooltip = tooltip;
            this._exported.emit_signal('NewToolTip', null);
        }
    }
}

const CSS = `
window.hearing-aids { background: @theme_bg_color; border: 1px solid alpha(@theme_fg_color, .25); }
.hearing-aids .title { font-weight: bold; }
.hearing-aids .message { color: #d98200; }
`;

// The popup. It doubles as the indicator HearingAidManager drives.
class Popup {
    constructor(position, color) {
        this._device = null;
        this._error = '';
        this._repairing = false;
        this._icon = new TrayIcon(color, () => this._toggle());

        this._window = new Gtk.Window({ title: _('Hearing aids'), resizable: false });
        this._window.set_default_size(300, -1);
        this._window.get_style_context().add_class('hearing-aids');
        this._window.connect('delete-event', () => this._window.hide_on_delete());
        this._window.connect('key-press-event', (w, event) => {
            if (event.get_keyval()[1] === Gdk.KEY_Escape)
                w.hide();
            return false;
        });
        this._place(position);

        const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 8, margin: 12 });
        this._title = new Gtk.Label({ xalign: 0 });
        this._title.get_style_context().add_class('title');
        this._batteryLabel = new Gtk.Label({ xalign: 0 });
        this._volumeGrid = new Gtk.Grid({ column_spacing: 10, row_spacing: 2 });
        this._programBox = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 2 });
        this._message = new Gtk.Label({ xalign: 0, wrap: true, max_width_chars: 36 });
        this._message.get_style_context().add_class('message');
        this._button = new Gtk.Button();
        this._button.connect('clicked', () => this._repair());
        for (const widget of [this._title, this._batteryLabel, this._volumeGrid,
            this._programBox, this._message, this._button])
            box.add(widget);
        this._window.add(box);
        box.show_all();
        this._reset();
    }

    _place(position) {
        if (!LayerShell || !LayerShell.is_supported()) {
            this._window.type_hint = Gdk.WindowTypeHint.DIALOG;
            this._window.window_position = Gtk.WindowPosition.MOUSE;
            return;
        }
        LayerShell.init_for_window(this._window);
        LayerShell.set_namespace(this._window, APP_ID);
        LayerShell.set_layer(this._window, LayerShell.Layer.TOP);
        LayerShell.set_keyboard_mode(this._window, LayerShell.KeyboardMode.ON_DEMAND);
        for (const edge of position.toUpperCase().split('-')) {
            LayerShell.set_anchor(this._window, LayerShell.Edge[edge], true);
            LayerShell.set_margin(this._window, LayerShell.Edge[edge], 6);
        }
    }

    _reset() {
        this._dropSliders();
        this._presets = new Map();
        this._active = null;
        this._batteries = [];
        this._hasAudio = true;
        this._alias = null;
        this._drawPrograms();
        this._refresh();
    }

    _toggle() {
        if (this._window.visible) {
            this._window.hide();
            return;
        }
        this._error = '';
        this._device?.readPresets().catch(() => {});
        this._refresh();
        this._window.present();
    }

    // Everything but the sliders and the programs.
    _refresh() {
        const connected = this._device !== null;
        this._title.label = this._alias ?? _('Hearing aids not connected');
        this._batteryLabel.label = this._batteries.join('     ');
        this._batteryLabel.visible = this._batteries.length > 0;

        let message = '';
        if (this._repairing)
            message = _('Working… this can take up to two minutes.');
        else if (this._error)
            message = this._error;
        else if (!connected)
            message = _('Turn off Bluetooth on the phone if the aids are connected to it.');
        else if (!this._hasAudio)
            message = _('No audio path to the aids');
        this._message.label = message;
        this._message.visible = message !== '';
        this._button.label = connected ? _('Repair the sound') : _('Connect');
        this._button.sensitive = !this._repairing;

        const program = this._presets.get(this._active);
        const lines = connected
            ? [program?.name, ...this._batteries, this._hasAudio ? null : _('No audio path to the aids')]
            : [_('Hearing aids not connected')];
        this._icon.update(connected ? this._hasAudio ? 'on' : 'warn' : 'off',
            lines.filter(l => l).join('\n'));
    }

    _repair() {
        this._error = '';
        try {
            const process = startRepair();
            this._repairing = true;
            process.wait_async(null, (p, res) => {
                p.wait_finish(res);
                this._repairing = false;
                if (!p.get_successful())
                    this._error = _('That did not work. Run connect-hearing-aids in a terminal for details.');
                this._refresh();
            });
        } catch (e) {
            console.warn(`${APP_ID}: cannot run fix-hearing-aids (${e.message})`);
            this._error = _('Cannot start the repair script.');
        }
        this._refresh();
    }

    showError(text) {
        this._error = text;
        this._refresh();
    }

    // --- called by HearingAidManager ---

    attach(device) {
        this._device = device;
        this._error = '';
        this.setAlias(device.alias);
        return this;
    }

    destroy() {
        this._device = null;
        this._reset();
    }

    setAlias(alias) {
        this._alias = alias;
        this._refresh();
    }

    setAudioPath(hasTransport) {
        this._hasAudio = hasTransport;
        this._refresh();
    }

    setBatteries(levels) {
        this._batteries = levels.filter(l => l.percent !== null)
            .map(({ label, percent }) => `${label} ${percent} %`);
        this._refresh();
    }

    setPresets(presets, active) {
        this._presets = presets;
        this.setActive(active);
    }

    setActive(active) {
        this._active = active;
        this._drawPrograms();
        this._refresh();
    }

    _drawPrograms() {
        for (const child of this._programBox.get_children())
            child.destroy();
        if (this._presets.size > 0) {
            this._programBox.add(new Gtk.Separator({ margin_bottom: 4 }));
            // A hidden first member, so that no program looks selected until
            // the aid has said which one is.
            const group = new Gtk.RadioButton();
            const sorted = [...this._presets].sort((a, b) => a[0] - b[0]);
            for (const [index, { name, available }] of sorted) {
                const radio = Gtk.RadioButton.new_with_label_from_widget(group, name);
                radio.active = index === this._active;
                radio.sensitive = available;
                radio.connect('toggled', () => {
                    if (radio.active)
                        this._selectProgram(index);
                });
                this._programBox.add(radio);
            }
            this._programBox.add(new Gtk.Separator({ margin_top: 4 }));
        }
        this._programBox.show_all();
        this._programBox.visible = this._presets.size > 0;
    }

    async _selectProgram(index) {
        await this._device?.setActive(index);
        // Go back to what the aid reports if it refused.
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
            if (this._active !== index)
                this._drawPrograms();
            return GLib.SOURCE_REMOVE;
        });
    }

    _dropSliders() {
        for (const entry of this._sliders?.values() ?? []) {
            if (entry.pending)
                GLib.source_remove(entry.pending);
        }
        this._sliders = new Map();
        this._sliderLayout = '';
        for (const child of this._volumeGrid.get_children())
            child.destroy();
        this._volumeGrid.visible = false;
    }

    setVolumes(volumes) {
        const layout = volumes.map(v => `${v.key}=${v.label}`).join('\n');
        if (layout !== this._sliderLayout) {
            this._dropSliders();
            this._sliderLayout = layout;
            volumes.forEach(({ key, label }, row) => this._addSlider(key, label, row));
            this._volumeGrid.show_all();
            this._volumeGrid.visible = volumes.length > 0;
        }
        for (const { key, volume } of volumes) {
            const entry = this._sliders.get(key);
            entry.volume = volume;
            // Do not fight the user's hand: catch up once it is still.
            if (!entry.pending)
                this._showVolume(entry);
        }
    }

    _addSlider(key, label, row) {
        const scale = Gtk.Scale.new_with_range(Gtk.Orientation.HORIZONTAL, 0, 100, 1);
        scale.value_pos = Gtk.PositionType.RIGHT;
        scale.hexpand = true;
        const entry = { scale, volume: null, updating: false, pending: 0, moved: false, still: 0 };
        scale.connect('value-changed', () => {
            if (entry.updating)
                return;
            entry.moved = true;
            entry.still = 0;
            if (entry.pending)
                return;
            // At most one write per 100 ms while dragging, then one second of
            // rest before following the aid again.
            entry.pending = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
                if (entry.moved) {
                    entry.moved = false;
                    this._device?.setVolume(key, Math.round(scale.get_value() * VCS_MAX / 100));
                } else if (++entry.still >= 10) {
                    entry.pending = 0;
                    this._showVolume(entry);
                    return GLib.SOURCE_REMOVE;
                }
                return GLib.SOURCE_CONTINUE;
            });
        });
        this._volumeGrid.attach(new Gtk.Label({ label, xalign: 0 }), 0, row, 1, 1);
        this._volumeGrid.attach(scale, 1, row, 1, 1);
        this._sliders.set(key, entry);
    }

    _showVolume(entry) {
        if (entry.volume === null)
            return;
        entry.updating = true;
        entry.scale.set_value(Math.round(entry.volume * 100 / VCS_MAX));
        entry.updating = false;
    }
}

function parseArguments(args) {
    const options = { position: 'top-right', color: '#ffffff' };
    for (let i = 0; i < args.length; i += 2) {
        const value = args[i + 1] ?? '';
        if (args[i] === '--position' && POSITIONS.includes(value))
            options.position = value;
        else if (args[i] === '--icon-color' && /^#[0-9a-fA-F]{6}$/.test(value))
            options.color = value;
        else
            return null;
    }
    return options;
}

function alreadyRunning() {
    const DO_NOT_QUEUE = 4, PRIMARY_OWNER = 1;
    const [reply] = Gio.DBus.session.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus',
        'org.freedesktop.DBus', 'RequestName',
        new GLib.Variant('(su)', ['io.github.gheop.HearingAidsTray', DO_NOT_QUEUE]),
        null, Gio.DBusCallFlags.NONE, -1, null).deepUnpack();
    return reply !== PRIMARY_OWNER;
}

function fail(text) {
    printerr(text);
    System.exit(1);
}

const options = parseArguments(System.programArgs);
if (!options)
    fail(USAGE);
GLib.set_prgname(APP_ID);
if (!Gtk.init_check(null)[0])
    fail('No graphical session.');
if (alreadyRunning())
    fail('Already running.');

const provider = new Gtk.CssProvider();
provider.load_from_data(CSS);
Gtk.StyleContext.add_provider_for_screen(Gdk.Screen.get_default(), provider,
    Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);

setGettext(_);
const popup = new Popup(options.position, options.color);
const aids = new HearingAidManager({
    createIndicator: device => popup.attach(device),
    notify: text => popup.showError(text),
});
aids.start();
await new GLib.MainLoop(null, false).runAsync();
