# WeChat live QR code

The upstream public entry point was (replace with your own when forking):

`https://<your-username>.github.io/<your-repo>/join/`

`entry-qr.png` encodes that URL and should not be replaced. It is the QR code
shown in the repository README and can also be reused in posters or other
promotional material.

To update an expired or full WeChat group, open
`https://<your-username>.github.io/<your-repo>/join/admin/`, sign in with the
designated administrator account, choose the new QR image, and upload it. The
image is stored as `community-assets/wechat-group.png` in the `onemancompany`
Supabase project. No Git commit or deployment is needed.

This is a template: set the Supabase project URL, publishable key, administrator
email and contact email to your own values before using it. Never add a Supabase
service-role key or any secret to this repository.
