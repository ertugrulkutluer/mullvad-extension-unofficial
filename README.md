# Mullvad Extension Unofficial: Mullvad VPN for Chrome and Brave

Use Mullvad VPN in your browser only, while the rest of your computer keeps its normal connection.
A free, open source extension for Chrome, Brave, Edge and other Chromium browsers on macOS, Windows and Linux.
You need a Mullvad account, but not the Mullvad app.

**[Download](https://github.com/ertugrulkutluer/mullvad-extension-unofficial/releases/latest)** · [Website](https://ertugrulkutluer.github.io/mullvad-extension-unofficial/) · [Türkçe](https://ertugrulkutluer.github.io/mullvad-extension-unofficial/tr/)

This is an independent project. It is not made, endorsed or supported by Mullvad VPN AB.

<p>
  <img src="docs/images/home.png" width="270" alt="Extension popup: this browser is on Mullvad, other apps are not affected, and one site uses Tokyo">
  <img src="docs/images/picker.png" width="270" alt="List of Mullvad countries and cities to choose from">
</p>

## What it does

- **VPN for the browser only.** One switch turns Mullvad on for this browser. Games, calls and other apps stay on your normal connection.
- **Any Mullvad location.** Pick a country, city or server.
- **Settings per site.** Give one site another location, or no VPN.
- **Kill switch.** If the connection drops, pages stop loading instead of showing your real IP.
- **Leak protection.** Blocks WebRTC leaks and sends DNS through the tunnel.

The extension is in English and Turkish.

## Install

You need a Mullvad account.

1. Download `extension.zip` from [Releases](https://github.com/ertugrulkutluer/mullvad-extension-unofficial/releases) and unzip it to a folder you'll keep.
2. Open `chrome://extensions` or `brave://extensions`, turn on Developer mode, click "Load unpacked" and choose that folder.
3. A page opens. Download the helper there and open it. On Linux, paste the command into a terminal.
4. Enter your Mullvad account number.

The helper isn't signed yet, so macOS and Windows warn about it. The page says how to continue.
On Linux, browsers installed through Snap or Flatpak usually can't start the helper. Use the browser's own package.

## How it works

Browser extensions can't open a VPN connection, and Mullvad's proxies only answer from inside one. So a small helper
does it. The browser starts it when you turn Mullvad on and stops it when you turn it off or quit. It runs WireGuard
inside its own process and gives the browser a local proxy. It needs no administrator rights and changes no system
network settings. If WireGuard is blocked on your network, it tries Mullvad's TCP mode on port 443.

While Mullvad is on, other programs on your computer could also use that local proxy if they look for it.
Local network addresses and `api.mullvad.net` always skip the tunnel.

## Uninstall

Log out in the extension and remove it from the browser. Then run the helper with `uninstall`:

```bash
"$HOME/Library/Application Support/Mullvad Extension Unofficial/helper" uninstall
```

```bash
"$HOME/.config/Mullvad Extension Unofficial/helper" uninstall
```

```bat
"%AppData%\Mullvad Extension Unofficial\helper.exe" uninstall
```

These are for macOS, Linux and Windows, in that order. To free the device slot on your account too, remove the device on mullvad.net.

## Questions

### Is there an official Mullvad extension for Chrome?

No. [Mullvad's own browser extension](https://mullvad.net/en/help/mullvad-browser-extension) works in Firefox-based browsers only.
It also needs the Mullvad app to be connected for its proxies to work.

### How is this different from split tunneling in the Mullvad app?

It is the other way round. [The app's split tunneling](https://mullvad.net/en/help/split-tunneling-with-the-mullvad-app) puts the whole computer on the VPN
and lets you leave some apps out. This puts only the browser on the VPN, which is often called inverse split tunneling.

### Why does it need a helper program?

Chrome doesn't let extensions open a WireGuard connection, and Mullvad has no servers a browser can use directly.

### Does it use one of my Mullvad devices?

Yes, one per computer. Browsers on the same computer share it. Mullvad allows five.

### How do I check a download?

Compare its SHA-256 checksum with the one listed next to the file on the [release page](https://github.com/ertugrulkutluer/mullvad-extension-unofficial/releases/latest).
You can also build everything yourself.

## Privacy

No analytics and no server of its own. See the [privacy policy](PRIVACY.md).

## Permissions

| Permission | Why |
| --- | --- |
| `nativeMessaging` | Talk to the helper |
| `proxy` | Send the browser through the tunnel |
| `privacy` | WebRTC protection |
| `storage` | Save settings |
| `alarms` | Reconnect after a drop |
| `activeTab` | Read the current site's address when you open the popup |
| `api.mullvad.net`, `am.i.mullvad.net` | Location list and connection check |

## Build and test

`./build.sh` makes every download in `dist/`. It needs macOS, Go and Node.

```bash
npm test
```

```bash
(cd helper && go test ./...)
```

```bash
npm run test:chrome
```

The last one runs the extension and helper in a throwaway Chrome profile against a fake Mullvad.
GitHub Actions runs all of this on macOS, Windows and Linux, except the Chrome test on macOS.

## License

[MIT](LICENSE)
