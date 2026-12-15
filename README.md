# Mullvad Extension Unofficial

An unofficial Chrome extension for people who use Mullvad VPN. Mullvad's own browser extension is Firefox only.
Not affiliated with or endorsed by Mullvad VPN AB.

- Shows whether the browser goes through Mullvad, and which address sites see.
- Sends the browser through another Mullvad location, on top of the VPN.
- Sets a location, or no proxy, for a single site and its subdomains.
- Blocks WebRTC from bypassing the proxy.

English and Turkish. No build step and no dependencies.

## What it can't do

It does not replace the Mullvad VPN app. Chrome extensions can't create a VPN tunnel, and Mullvad's SOCKS5 proxies
only answer from inside one. Keep the app connected. Only Chrome's traffic uses the chosen location.

"No proxy" means the site skips the browser proxy. It still goes through the VPN app.

## Install

1. Open `chrome://extensions` and turn on Developer mode.
2. Click "Load unpacked" and choose the `extension` folder.

For Incognito, open the extension's details and turn on "Allow in Incognito".

## Privacy

No analytics and no server of its own. It contacts only:

- `api.mullvad.net` for the location list, at most every 12 hours
- `am.i.mullvad.net` and `ipv4.am.i.mullvad.net` when the popup opens or a setting changes

Settings, including the sites you set rules for, stay in Chrome's local storage.

If every server chosen for a location is down, pages fail to load. They never fall back to a direct connection.
Local network addresses, `api.mullvad.net` and `ipv4.am.i.mullvad.net` always skip the proxy.

Full text: [privacy policy](PRIVACY.md).

## Permissions

| Permission | Why |
| --- | --- |
| `proxy` | Route the browser or single sites |
| `privacy` | WebRTC protection |
| `storage` | Save settings |
| `activeTab` | Read the current site's address when you open the popup |
| The three Mullvad hosts above | Location list and connection check |

## Test

```bash
npm test
```

```bash
npm run test:chrome
```

The second one starts a throwaway Chrome profile and a fake local SOCKS5 server. It needs internet access.

## License

[MIT](LICENSE)
