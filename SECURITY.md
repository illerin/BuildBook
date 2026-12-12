# BuildBook Security Notes

BuildBook is intended for trusted personal or workshop networks. Do not expose the direct LAN server port to the public internet.

Recommended setup:
- Use Tailscale, a VPN, or a reverse proxy with HTTPS for remote access.
- Keep the LAN access token enabled unless all access is already protected by another trusted layer.
- Enable web login when using a domain or reverse proxy.
- Use pairing codes for multi-computer sync, then revoke devices that should no longer connect.
- Keep Windows and BuildBook updated.

Host sync model:
- One computer acts as the authoritative host.
- Paired client computers receive per-device credentials.
- Pairing codes expire. Repeated wrong codes lock out the computer that sent them; the code itself is withdrawn after many failures.
- Linked file paths belong to the host computer; project exports pack those files as portable local copies.

How access is decided:
- Whether a visitor counts as "local" is decided from the network connection, not from the address typed into the browser. A request that arrives through a reverse proxy is always treated as remote and must log in.
- If your reverse proxy does not add forwarding headers (`X-Forwarded-For` or similar), BuildBook cannot tell proxied visitors from local ones. Set web login to apply to all access in that case.
- Changes are refused unless they come from the BuildBook page itself, so another website open in the same browser cannot change your data.
- File links that a browser or paired device adds to the shared data are not trusted on the host: the host will not serve those files over the network, will not contact network locations they name, and will not run programs they point to. Linking the file again on the host makes it trusted.
- The access code in a shared link (`?access=`) is visible to anyone who sees the link. After the first visit the browser keeps it in a cookie instead.

Known limits:
- The built-in server uses plain HTTP, so the access code, login, and data can be read by anyone able to watch the network. Use a VPN or an HTTPS reverse proxy when that matters.
- Logging out ends that browser's session on the host, so a copied cookie stops working. To end every session at once, change the web password.
- BuildBook is not a multi-user internet service.
- Reverse proxy authentication or VPN access is still recommended for any access outside the LAN.
- If you suspect a security issue, report it through the GitHub repository issue tracker or security advisory feature if enabled.

## Login secrets

The web login password hash, the session signing secret and the LAN access code
are stored in `buildbook-host-secrets.json` in the app data folder, not in the
workspace data that browsers and paired computers download. Only the desktop
app on the host can read or change them, and a browser or paired computer
cannot change the web login or LAN access settings. Full backups made from the
host still include the password hash, so treat backup files as private.
