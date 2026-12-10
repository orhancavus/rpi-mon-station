# Control Pi 5 Onboard LEDs via Privileged sysfs Helper and systemd Oneshot

We control the Raspberry Pi 5 `ACT` and `PWR` onboard LEDs at runtime by writing to `/sys/class/leds/{ACT,PWR}/{trigger,brightness}` through a root-owned allowlisted helper (`/usr/local/sbin/rpi-leds-ctl`) invoked via `sudo -n`, persisting desired state in `/etc/rpi-leds.conf` and restoring it at boot with `rpi-leds.service`. To match Raspberry Pi 5 hardware conventions, turning `ACT` on restores default storage-activity blinking (`trigger=mmc0`), turning `PWR` on lights solid red (`trigger=default-on`, `brightness=1`), and turning either LED off sets `trigger=none` and `brightness=0`.

## Considered Options

- **Edit `/boot/firmware/config.txt` (`dtparam=act_led_trigger=...`)**: Rejected because modifying boot firmware config from a web dashboard carries unnecessary boot-corruption risk and still cannot toggle LEDs live without `sysfs` writes.
- **`udev` rule granting the app user write access + app-local JSON state**: Rejected because LED state would only restore after the Next.js server starts rather than at OS boot, and it would diverge from the existing `/usr/local/sbin/rpi-power-schedule-ctl` privilege boundary.
- **Uniform solid `brightness=1` for both LEDs**: Rejected because forcing `ACT` solid-on loses useful storage-activity blinking, while Raspberry Pi 5 leaves `PWR` off during normal OS operation unless explicitly lit.

## Consequences

- LED changes apply immediately without rebooting and survive reboots once the OS starts `rpi-leds.service`, but early bootloader/halt LED behavior remains governed by Raspberry Pi firmware.
- Hosts require a one-time root installation of `/usr/local/sbin/rpi-leds-ctl`, `/etc/sudoers.d/rpi-leds`, and `rpi-leds.service`; without it, the dashboard gracefully degrades to read-only LED status.
