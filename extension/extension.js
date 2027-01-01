// Hearing Aid Presets: a top bar indicator while an LE Audio hearing aid that
// exposes the Hearing Access Service (HAS, 0x1854) is connected, with a menu
// to switch its programs. Everything goes through the GATT objects BlueZ
// exports on D-Bus: no daemon, no HAP client needed in BlueZ.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Clutter from 'gi://Clutter';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { Slider } from 'resource:///org/gnome/shell/ui/slider.js';
import { Extension, gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';
import { HearingAidManager, VCS_MAX, setGettext, startRepair } from './hearingAids.js';

const Indicator = GObject.registerClass(
class HearingAidIndicator extends PanelMenu.Button {
    _init(extension, device) {
        super._init(0.0, 'Hearing Aid Presets');
        this._device = device;
        this._items = new Map();

        const iconPath = `${extension.path}/icons/hearing-aid-symbolic.svg`;
        this.add_child(new St.Icon({
            gicon: Gio.icon_new_for_string(iconPath),
            style_class: 'system-status-icon',
        }));

        this._header = new PopupMenu.PopupMenuItem(device.alias, { reactive: false });
        this._header.label.add_style_class_name('popup-subtitle-menu-item');
        this.menu.addMenuItem(this._header);
        this._battery = new PopupMenu.PopupBaseMenuItem({ reactive: false });
        this._batteryBox = new St.BoxLayout({ style: 'spacing: 18px;' });
        this._battery.add_child(this._batteryBox);
        this._battery.visible = false;
        this.menu.addMenuItem(this._battery);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._volumeSection = new PopupMenu.PopupMenuSection();
        this._volumeSection.actor.visible = false;
        this.menu.addMenuItem(this._volumeSection);
        this._volumeSeparator = new PopupMenu.PopupSeparatorMenuItem();
        this._volumeSeparator.visible = false;
        this.menu.addMenuItem(this._volumeSeparator);
        this._sliders = new Map();
        this._section = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._section);
        this._section.addMenuItem(new PopupMenu.PopupMenuItem(_('Reading programs…'), { reactive: false }));

        // The aids stay connected and answer GATT while the audio path is
        // gone, so the menu looks healthy when there is no sound at all.
        // Say it here, next to the repair, rather than leaving it to guesswork.
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._noAudio = new PopupMenu.PopupMenuItem(_('No audio path to the aids'), { reactive: false });
        this._noAudio.label.add_style_class_name('popup-subtitle-menu-item');
        this._noAudio.visible = false;
        this.menu.addMenuItem(this._noAudio);
        const repair = new PopupMenu.PopupMenuItem(_('Repair the sound'));
        repair.connect('activate', () => this._repair());
        this.menu.addMenuItem(repair);

        // An aid once answered Read Presets with a single entry flagged as
        // last, and nothing re-read the list for an hour. One write and a
        // few indications per menu opening is cheap insurance.
        this._openId = this.menu.connect('open-state-changed', (menu, open) => {
            if (open)
                this._device.readPresets().catch(() => {});
        });
    }

    setPresets(presets, active) {
        this._section.removeAll();
        this._items.clear();
        if (presets.size === 0) {
            this._section.addMenuItem(new PopupMenu.PopupMenuItem(_('No programs'), { reactive: false }));
            return;
        }
        const sorted = [...presets.entries()].sort((a, b) => a[0] - b[0]);
        for (const [index, preset] of sorted) {
            const item = new PopupMenu.PopupMenuItem(preset.name);
            item.setSensitive(preset.available);
            item.setOrnament(index === active
                ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
            item.connect('activate', () => this._device.setActive(index));
            this._section.addMenuItem(item);
            this._items.set(index, item);
        }
    }

    setActive(active) {
        for (const [index, item] of this._items) {
            item.setOrnament(index === active
                ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
        }
    }

    setAlias(alias) {
        this._header.label.text = alias;
    }

    // volumes: [{ key, label, volume }], one per aid exposing VCS, left first
    setVolumes(volumes) {
        // Labels and order can change after creation (side known later), and
        // menu items cannot be reordered in place: rebuild the sliders then.
        const layout = volumes.map(v => `${v.key}=${v.label}`).join('\n');
        if (layout !== this._sliderLayout) {
            for (const [key, entry] of [...this._sliders])
                this._dropSlider(key, entry);
            this._sliderLayout = layout;
        }
        for (const { key, label, volume } of volumes) {
            let entry = this._sliders.get(key);
            if (!entry) {
                const item = new PopupMenu.PopupBaseMenuItem({ activate: false });
                item.add_child(new St.Label({
                    text: label,
                    y_align: Clutter.ActorAlign.CENTER,
                    style: 'min-width: 4em;',
                }));
                const slider = new Slider(0);
                slider.accessible_name = label;
                item.add_child(slider);
                entry = { item, slider, updating: false, pending: 0 };
                slider.connect('notify::value', () => {
                    if (entry.updating)
                        return;
                    // The aid confirms every step with a notification; coalesce
                    // the drag into one write per 100 ms.
                    if (entry.pending)
                        GLib.source_remove(entry.pending);
                    entry.pending = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
                        entry.pending = 0;
                        this._device.setVolume(key, Math.round(slider.value * VCS_MAX));
                        return GLib.SOURCE_REMOVE;
                    });
                });
                this._volumeSection.addMenuItem(item);
                this._sliders.set(key, entry);
            }
            if (volume !== null && !entry.pending) {
                entry.updating = true;
                entry.slider.value = volume / VCS_MAX;
                entry.updating = false;
            }
        }
        this._volumeSection.actor.visible = volumes.length > 0;
        this._volumeSeparator.visible = volumes.length > 0;
    }

    // true when BlueZ exports no audio transport for the aids: they are
    // connected, the menu is full, and nothing can play.
    setAudioPath(hasTransport) {
        this._noAudio.visible = !hasTransport;
    }

    _repair() {
        try {
            startRepair();
        } catch (e) {
            console.warn(`hearing-aid-presets: cannot run fix-hearing-aids (${e.message})`);
            Main.notify(_('Hearing aids'), _('Cannot start the repair script.'));
        }
    }

    _dropSlider(key, entry) {
        if (entry.pending) {
            GLib.source_remove(entry.pending);
            entry.pending = 0;
        }
        entry.item.destroy();
        this._sliders.delete(key);
    }

    destroy() {
        if (this._openId) {
            this.menu.disconnect(this._openId);
            this._openId = 0;
        }
        for (const [key, entry] of [...this._sliders])
            this._dropSlider(key, entry);
        super.destroy();
    }

    // levels: [{ label, percent }], one per aid, left first
    setBatteries(levels) {
        const known = levels.filter(l => l.percent !== null);
        this._batteryBox.destroy_all_children();
        this._battery.visible = known.length > 0;
        for (const { label, percent } of known) {
            const cell = new St.BoxLayout({ style: 'spacing: 6px;' });
            cell.add_child(new St.Label({
                text: label,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'popup-subtitle-menu-item',
            }));
            const step = Math.min(100, Math.max(0, Math.round(percent / 10) * 10));
            cell.add_child(new St.Icon({
                icon_name: `battery-level-${step}-symbolic`,
                style_class: 'popup-menu-icon',
            }));
            cell.add_child(new St.Label({ text: `${percent} %`, y_align: Clutter.ActorAlign.CENTER }));
            this._batteryBox.add_child(cell);
        }
    }
});

export default class HearingAidPresetsExtension extends Extension {
    enable() {
        setGettext(_);
        this._aids = new HearingAidManager({
            createIndicator: device => {
                const indicator = new Indicator(this, device);
                Main.panel.addToStatusArea(this.uuid, indicator);
                return indicator;
            },
            notify: text => Main.notify(_('Hearing aids'), text),
        });
        this._aids.start();
    }

    disable() {
        this._aids.stop();
        this._aids = null;
    }
}
